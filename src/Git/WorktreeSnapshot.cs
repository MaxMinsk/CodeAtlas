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

    public static async Task<WorktreeSnapshot> Capture(GitSource git,Options options,string head,CancellationToken token)
    {
        var checkout=new LocalCheckout(git);
        var tree=new WorktreeSnapshot(head);
        var tracked=await checkout.Read(token,["diff","--no-renames","--no-ext-diff","--no-textconv","--ignore-submodules=all","--name-only","-z",head,"--"]);
        var extra=await checkout.Read(token,["ls-files","--others","--exclude-standard","-z"]);
        long remaining=256L*1024*1024;
        using var hash=IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        void Add(string value)=>hash.AppendData(Encoding.UTF8.GetBytes(value+"\0"));
        Add("codeatlas-worktree-v1");
        Add(head);
        foreach(var path in (tracked+"\0"+extra).Split('\0',StringSplitOptions.RemoveEmptyEntries)
            .Distinct(StringComparer.Ordinal).Order(StringComparer.Ordinal))
        {
            token.ThrowIfCancellationRequested();
            if(!options.Accepts(path)&&!(options.Unity&&CodeIndex.Configuration(path)))continue;
            if(!GitSource.ValidFilePath(path))throw new InvalidDataException("Unsupported local source path.");
            Add(path);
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
            Add(oid??"deleted");
        }
        if(git.Resolve("HEAD")!=head)throw new IOException("HEAD moved. Retry the local query.");
        if(tree.changes.Count!=0)tree.Id=Convert.ToHexStringLower(hash.GetHashAndReset());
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
