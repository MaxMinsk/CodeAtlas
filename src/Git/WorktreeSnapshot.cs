using System.Security.Cryptography;
using System.Text;

// A private, immutable tree for a single indexing job. Only the changed inputs
// are held here. No Git object, ref, staging entry or working file is written.
sealed class WorktreeSnapshot(string head)
{
    public string Head {get;}=head;
    public string Id {get;private set;}=head;
    readonly Dictionary<string,string?> changes=new(StringComparer.Ordinal);
    readonly Dictionary<string,byte[]> content=new(StringComparer.Ordinal);
    public IEnumerable<string> Paths=>changes.Keys;
    public bool Contains(string oid)=>content.ContainsKey(oid);
    public byte[] Read(string oid)=>content[oid];

    public static WorktreeSnapshot Restore(string head,Dictionary<string,byte[]?> files,Options options)
    {
        var tree=new WorktreeSnapshot(head);
        foreach(var (path,bytes) in files.OrderBy(p=>p.Key,StringComparer.Ordinal)){
            if(!options.Accepts(path)&&!(options.Unity&&CodeIndex.Configuration(path)))continue;
            if(!GitSource.ValidFilePath(path))throw new InvalidDataException("Invalid saved source path.");
            var id=bytes==null?null:Convert.ToHexStringLower(SHA256.HashData(bytes));
            tree.changes.Add(path,id);
            if(id!=null)tree.content.TryAdd(id,bytes!);
        }
        tree.Seal();
        return tree;
    }

    // Both readers insert paths in ordinal order. Equal content must address the
    // same delta regardless of whether it came from a checkpoint or the worktree.
    void Seal()
    {
        if(changes.Count==0)return;
        using var hash=IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        void Add(string value)=>hash.AppendData(Encoding.UTF8.GetBytes(value+"\0"));
        Add("codeatlas-worktree-v1");
        Add(Head);
        foreach(var (path,id) in changes){
            Add(path);
            Add(id??"deleted");
        }
        Id=Convert.ToHexStringLower(hash.GetHashAndReset());
    }

    public static async Task<WorktreeSnapshot> Capture(GitSource git,Options options,string head,CancellationToken token,bool staged=false)
    {
        using var metric=AgentMetrics.Measure(AgentMetrics.Stage.Discovery);
        var checkout=new LocalCheckout(git);
        var tree=new WorktreeSnapshot(head);
        if(staged){
            // Use immutable index blob IDs directly. Never run write-tree or read the working copy.
            var rows=(await checkout.Read(token,["diff","--cached","--no-renames","--no-ext-diff","--no-textconv",
                "--ignore-submodules=all","--raw","--no-abbrev","-z",head,"--"])).Split('\0',StringSplitOptions.RemoveEmptyEntries);
            using var digest=IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            digest.AppendData(Encoding.UTF8.GetBytes("codeatlas-staged-v1\0"+head+"\0"));
            for(int i=0;i<rows.Length;i+=2){
                var path=rows[i+1];
                if(!options.Accepts(path)&&!(options.Unity&&CodeIndex.Configuration(path)))continue;
                var fields=rows[i].Split(' ');
                if(!GitSource.ValidFilePath(path)||fields[4]=="U"||fields[4]!="D"&&!fields[1].StartsWith("100",StringComparison.Ordinal))
                    throw new InvalidDataException("Resolve conflicts or linked files before indexing staged edits.");
                tree.changes.Add(path,fields[4]=="D"?null:fields[3]);
                digest.AppendData(Encoding.UTF8.GetBytes(rows[i]+"\0"+path+"\0"));
            }
            if(tree.changes.Count!=0)tree.Id=Convert.ToHexStringLower(digest.GetHashAndReset());
            if(git.Resolve("HEAD")!=head)throw new IOException("HEAD moved. Refresh changes.");
            return tree;
        }
        var tracked=await checkout.Read(token,["diff","--no-renames","--no-ext-diff","--no-textconv","--ignore-submodules=all","--name-only","-z",head,"--"]);
        var extra=await checkout.Read(token,["ls-files","--others","--exclude-standard","-z"]);
        long remaining=256L*1024*1024;
        foreach(var path in (tracked+"\0"+extra).Split('\0',StringSplitOptions.RemoveEmptyEntries)
            .Distinct(StringComparer.Ordinal).Order(StringComparer.Ordinal))
        {
            token.ThrowIfCancellationRequested();
            if(!options.Accepts(path)&&!(options.Unity&&CodeIndex.Configuration(path)))continue;
            if(!GitSource.ValidFilePath(path))throw new InvalidDataException("Unsupported local source path.");
            string? oid=null;
            try
            {
                var file=git.Root;
                foreach(var part in path.Split('/')){
                    file=Path.Join(file,part);
                    if((File.GetAttributes(file)&FileAttributes.ReparsePoint)!=0)
                        throw new InvalidDataException("Linked files cannot be indexed: "+path);
                }
                using var input=new FileStream(file,FileMode.Open,FileAccess.Read,FileShare.Read|FileShare.Delete);
                if(input.Length>remaining)throw new InvalidDataException("Local index input exceeds 256 MiB. Narrow the change set.");
                var bytes=new byte[checked((int)input.Length)];
                input.ReadExactly(bytes);
                remaining-=bytes.Length;
                oid=Convert.ToHexStringLower(SHA256.HashData(bytes));
                tree.content.TryAdd(oid,bytes);
            }
            catch(Exception e) when(e is FileNotFoundException or DirectoryNotFoundException){/* Deleted path. */}
            tree.changes.Add(path,oid);
        }
        if(git.Resolve("HEAD")!=head)throw new IOException("HEAD moved. Retry the local query.");
        tree.Seal();
        return tree;
    }

    public Dictionary<string,string> Apply(Dictionary<string,string> original,Func<string,bool> select)
    {
        var result=new Dictionary<string,string>(original,StringComparer.Ordinal);
        foreach(var (path,id) in changes)
        {
            if(!select(path))continue;
            if(id==null)result.Remove(path);
            else result[path]=id;
        }
        return result.OrderBy(p=>p.Key,StringComparer.Ordinal).ToDictionary();
    }
}
