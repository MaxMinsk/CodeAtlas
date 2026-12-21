using System.Diagnostics;
using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;

record Annotation(string Sha, string Author, string Date, string Message, string FullSha, long AuthorTime);
record Revision(string Sha, string Author, string Date, string Message);

sealed class GitSource
{
    private readonly string directory;
    public string Root { get; }
    public WorktreeSnapshot? Worktree { get; init; }
    public string GitRevision(string sha)=>Worktree?.Id==sha?Worktree.Head:sha;
    // Use the same spelling for all clone keys. Git still receives the real path.
    public string IdentityRoot { get; }
    public string RepositoryKey { get; }
    public string? PreviousRepositoryKey { get; }

    public GitSource(string directory)
    {
        this.directory=directory;
        string original=Path.GetFullPath(directory);
        Root=Path.TrimEndingDirectorySeparator(original);
        IdentityRoot=OperatingSystem.IsWindows()?Root.ToUpperInvariant():Root;
        RepositoryKey=Key(IdentityRoot);
        if (original!=IdentityRoot) PreviousRepositoryKey=Key(original);

        static string Key(string value) => Convert.ToHexStringLower(
            System.Security.Cryptography.SHA256.HashData(Encoding.UTF8.GetBytes(value)))[..24];
    }

    // Count decoded Git objects separately for each indexing job. The byte
    // count is local uncompressed payload, never an estimate of network use.
    private static readonly AsyncLocal<BlobReads?> reading=new();
    public sealed class BlobReads : IDisposable
    {
        private readonly BlobReads? before=reading.Value;
        public int SourceFiles,OtherObjects;
        public long Bytes;
        public BlobReads()=>reading.Value=this;
        public void Dispose()=>reading.Value=before;
    }
    public string? ReviewObjectsPath { get; set; }
    public CancellationToken DesktopStop { private get; set; }
    public string Name => new DirectoryInfo(directory).Name;
    public bool IsHistoryBoundary(string sha)
    {
        // Git log hides shallow parents. They still appear after the tree header.
        var (header, _) = RunLimited(96, "cat-file", "commit", sha);
        int end = header.IndexOf('\n');
        return end >= 0 && header.AsSpan(end + 1).StartsWith("parent ", StringComparison.Ordinal);
    }

    public string Resolve(string reference) => Run("rev-parse","--verify","--end-of-options", reference+"^{commit}").Trim();

    public static GitSource Open(Options options, string root)
    {
        if (options.Repository is null)
        {
            var demo = new GitSource(Path.Combine(root,".atlas","Starfall"));
            demo.Seed(Path.Combine(root,"Sample"));
            options.Ref = "develop";
            return demo;
        }
        var repo=OpenDirectory(options.Repository);
        if (options.Desktop && options.Ref==null) options.Ref=Desktop.RepositoryBranches(repo).Branch;
        if (options.Ref == null)
        {
            var refs = repo.Run("for-each-ref","--format=%(refname)","refs/heads/develop","refs/remotes/origin/develop").Split('\n');
            options.Ref = refs.Contains("refs/remotes/origin/develop") ? "origin/develop"
                : refs.Contains("refs/heads/develop") ? "develop" : "HEAD";
        }
        return repo;
    }

    public static GitSource OpenDirectory(string path)
    {
        if (!Directory.Exists(path)) throw new DirectoryNotFoundException(path);
        var (root,limited)=new GitSource(path).RunLimited(32768,"rev-parse","--show-toplevel");
        if (limited) throw new IOException("The Git repository path is too long.");
        return new GitSource(root.TrimEnd('\r','\n'));
    }

    public async Task FetchOrigin(CancellationToken token)
    {
        string aliases=Run("for-each-ref","--format=%(symref)","refs/remotes/origin/");
        if (aliases.Split('\n',StringSplitOptions.RemoveEmptyEntries).Any(refname=>!refname.StartsWith("refs/remotes/origin/",StringComparison.Ordinal)))
            throw new InvalidOperationException("An origin tracking ref points outside the tracking namespace.");

        string hooks=OperatingSystem.IsWindows() ? "NUL" : "/dev/null";
        var info=StartInfo("-c","credential.interactive=false","-c","core.askPass=","-c","core.hooksPath="+hooks,
            "-c","fetch.writeCommitGraph=false","fetch","--quiet","--atomic","--no-tags","--no-prune","--no-prune-tags",
            "--no-recurse-submodules","--no-write-fetch-head","--no-auto-maintenance","--refmap=","--","origin",
            "+refs/heads/*:refs/remotes/origin/*","^refs/heads/HEAD");
        await RunFetch(info,token);
    }

    public async Task FetchUpstream(string remote,string source,string tracking,CancellationToken token)
    {
        var hooks=OperatingSystem.IsWindows()?"NUL":"/dev/null";
        var info=StartInfo("-c","credential.interactive=false","-c","core.askPass=","-c","core.hooksPath="+hooks,
            "-c","fetch.writeCommitGraph=false","fetch","--quiet","--atomic","--no-tags","--no-prune","--no-prune-tags",
            "--no-recurse-submodules","--no-write-fetch-head","--no-auto-maintenance","--refmap=","--",remote,
            "+"+source+":"+tracking);
        await RunFetch(info,token);
    }

    private async Task RunFetch(ProcessStartInfo info,CancellationToken token)
    {
        info.Environment.Remove("GIT_ASKPASS");
        info.Environment["SSH_ASKPASS_REQUIRE"]="never";
        info.Environment["GCM_INTERACTIVE"]="never";
        info.Environment["GIT_SSH_COMMAND"]="ssh -o BatchMode=yes -o StrictHostKeyChecking=yes";
        info.Environment["GIT_ALLOW_PROTOCOL"]="file:git:http:https:ssh";
        using var timeout=CancellationTokenSource.CreateLinkedTokenSource(token);
        timeout.CancelAfter(TimeSpan.FromSeconds(30));
        using var process=Process.Start(info) ?? throw new InvalidOperationException("Git could not start.");
        using var closing=StopWithDesktop(process);
        process.StandardInput.Close();
        var output=process.StandardOutput.BaseStream.CopyToAsync(Stream.Null,timeout.Token);
        var errors=process.StandardError.BaseStream.CopyToAsync(Stream.Null,timeout.Token);
        try
        {
            await Task.WhenAll(process.WaitForExitAsync(timeout.Token),output,errors).WaitAsync(timeout.Token);
            if (process.ExitCode!=0) throw new InvalidOperationException("Git could not fetch origin.");
        }
        finally
        {
            try { if (!process.HasExited) process.Kill(entireProcessTree:true); }
            catch (InvalidOperationException) when (process.HasExited) { }
        }
    }

    // Reuse a tree walk the indexer already performs. A warm snapshot may have
    // skipped it, so populate this small path-only catalog lazily in that case.
    private readonly Dictionary<string,string[]> documentFiles = new(StringComparer.Ordinal);
    public string[] DocumentFiles(string sha)
    {
        lock(documentFiles) if(documentFiles.TryGetValue(sha,out var known))return known;
        Blobs(sha,static _=>false,out var paths);
        return paths;
    }
    public static bool IsMarkdown(string path) => path.EndsWith(".md",StringComparison.OrdinalIgnoreCase)
        || path.EndsWith(".markdown",StringComparison.OrdinalIgnoreCase);
    public static bool IsAssemblyFile(string path) => path.EndsWith(".asmdef",StringComparison.OrdinalIgnoreCase)
        || path.EndsWith(".asmref",StringComparison.OrdinalIgnoreCase);

    // Preserve the C# index in mixed repositories. A docs-only snapshot gets a
    // plain-text index from this same Git tree, including for historical SHAs.
    public Dictionary<string,string> IndexBlobs(string sha,Options options)
    {
        var entries=Blobs(sha,p=>options.Accepts(p)||((IsMarkdown(p)||IsAssemblyFile(p))&&options.InScope(p)),out var docs);
        if (entries.Keys.Any(options.Accepts)){
            foreach (var path in docs) entries.Remove(path);
            if(Worktree!=null)foreach(var path in Worktree.Paths.Where(IsAssemblyFile))entries.Remove(path);
        }
        return entries;
    }

    public Dictionary<string,string> Blobs(string sha, Func<string,bool> select) => Blobs(sha,select,out _);
    private Dictionary<string,string> Blobs(string sha, Func<string,bool> select,out string[] paths)
    {
        if(Worktree is {} tree && tree.Id==sha && sha!=tree.Head)
            return tree.Apply(Blobs(tree.Head,select,out paths),select);
        var docs=new List<string>();
        var entries = new Dictionary<string,string>(StringComparer.Ordinal);
        foreach (var row in Run("ls-tree","-rz","--full-tree",sha).Split('\0',StringSplitOptions.RemoveEmptyEntries))
        {
            if (!row.StartsWith("100",StringComparison.Ordinal)) continue;
            int tab = row.IndexOf('\t');
            string path = row[(tab+1)..];
            if (IsMarkdown(path)||IsAssemblyFile(path)) docs.Add(path);
            if (select(path)) entries.Add(path,row[(row.LastIndexOf(' ',tab)+1)..tab]);
        }
        paths=docs.ToArray();
        lock(documentFiles)
        {
            if(documentFiles.Count>=8 && !documentFiles.ContainsKey(sha)) documentFiles.Remove(documentFiles.Keys.First());
            documentFiles[sha]=paths;
        }
        return entries;
    }

    public IEnumerable<(string Path,string? Code)> Sources(string sha, Func<string,bool> select, int maxKiB, Action<int>? count = null)
    {
        var entries = Blobs(sha,select);
        count?.Invoke(entries.Count);
        return ReadBlobs(entries,maxKiB);
    }

    internal static bool ValidFilePath(string path) => path.Length is >0 and <=8192 && !path.Contains('\\') &&
        !(path.Length>=2 && char.IsAsciiLetter(path[0]) && path[1]==':') &&
        !path.Any(char.IsControl) && !path.Split('/').Any(part=>part is "" or "." or "..");

    internal static (string Id,long Size)? FileEntry(string row,string sha,string path)
    {
        int tab=row.IndexOf('\t');
        if (tab<0 || row[(tab+1)..]!=path+"\0") return null;
        var fields=row[..tab].Split(' ',StringSplitOptions.RemoveEmptyEntries);
        if (fields.Length!=4 || fields[0] is not ("100644" or "100755") || fields[1]!="blob" ||
            fields[2].Length!=sha.Length || !fields[2].All(char.IsAsciiHexDigit) ||
            !long.TryParse(fields[3],NumberStyles.None,CultureInfo.InvariantCulture,out var size)) return null;
        return (fields[2],size);
    }

    // Look up a single tracked file without enumerating the Unity asset tree.
    // Use the exact blob id and reject links, directories and submodules.
    public (int Status,string? Text) ReviewText(string sha,string path,int maxKiB)
    {
        if (!ValidFilePath(path)) return (404,null);
        string row=Run("--literal-pathspecs","ls-tree","-lz","--full-tree",sha,"--",path);
        if (FileEntry(row,sha,path) is not {} file) return (404,null);
        if (file.Size>maxKiB*1024L) return (413,null);
        var text=ReadBlobs(new() { [path]=file.Id },maxKiB,strictText:true).Single().Code;
        return text==null ? (415,null) : (200,text);
    }

    // Read immutable objects through a single process, independent of the checkout.
    public IEnumerable<(string Path,string? Code)> ReadBlobs(Dictionary<string,string> entries, int maxKiB, bool strictText=false,
        Dictionary<string,string>? skips=null)
    {
        foreach (var (path,bytes) in ReadBlobBytes(entries,maxKiB))
        {
            string? code = null;
            if (bytes!=null)
            {
                using var reader = new StreamReader(new MemoryStream(bytes), strictText ? new UTF8Encoding(false,true) : Encoding.UTF8, true);
                try { code = reader.ReadToEnd().ReplaceLineEndings("\n"); }
                catch (DecoderFallbackException) when (strictText) { code=null; }
                if(code!=null&&code.StartsWith("version https://git-lfs.github.com/spec/",StringComparison.Ordinal)){
                    skips?.TryAdd(path,"gitLfsPointer");
                    code=null;
                }
                if(code?.Contains('\0')==true)code=null;
            }
            if(code==null)skips?.TryAdd(path,bytes==null?"sizeLimit":"binaryOrInvalidText");
            yield return (path,code);
        }
    }

    public IEnumerable<(string Path,byte[]? Bytes)> ReadBlobBytes(Dictionary<string,string> entries, int maxKiB, long budget=long.MaxValue)
    {
        if(entries.Count==0)yield break;
        var info = StartInfo();
        info.StandardInputEncoding = new UTF8Encoding(false);
        info.ArgumentList.Add("cat-file");
        info.ArgumentList.Add("--batch");
        info.ArgumentList.Add("--buffer");
        using var proc = Process.Start(info)!;
        using var closing = StopWithDesktop(proc);
        var errors = proc.StandardError.ReadToEndAsync();
        // Pump both pipes concurrently. Writing and flushing an oid per response
        // costs a process round trip per source on a large checkout.
        var writer=Task.Run(async ()=>
        {
            using var stream=proc.StandardInput;
            stream.NewLine="\n";
            stream.AutoFlush=false;
            foreach(var oid in entries.Values)
                if(Worktree?.Contains(oid)!=true)await stream.WriteLineAsync(oid.AsMemory());
        });
        using var input = new BufferedStream(proc.StandardOutput.BaseStream,65536);
        byte[] header = new byte[128], discard = new byte[32768];
        try
        {
            foreach (var (path,oid) in entries)
            {
                if(Worktree?.Contains(oid)==true){
                    var local=Worktree.Read(oid);
                    bool fits=local.Length<=maxKiB*1024L&&local.Length<=budget;
                    if(fits)budget-=local.Length;
                    yield return (path,fits?local:null);
                    continue;
                }
                int n = 0;
                while (true)
                {
                    int b = input.ReadByte();
                    if (b == '\n') break;
                    if (b < 0 || n == header.Length) throw new IOException("Invalid git cat-file header");
                    header[n++] = (byte)b;
                }
                string[] fields = Encoding.ASCII.GetString(header,0,n).Split(' ');
                if (fields.Length != 3 || fields[1] != "blob" || !long.TryParse(fields[2], out long size))
                    throw new IOException($"Missing Git object for {path}. Check that the clone contains its blobs.");
                if(reading.Value is {} counts)
                {
                    if(path.EndsWith(".cs",StringComparison.OrdinalIgnoreCase))counts.SourceFiles++;
                    else counts.OtherObjects++;
                    counts.Bytes+=size;
                }
                byte[]? bytes = null;
                if (size <= maxKiB * 1024L && size<=budget)
                {
                    bytes = new byte[(int)size];
                    input.ReadExactly(bytes);
                    budget-=size;
                }
                else
                {
                    while (size > 0)
                    {
                        int take = (int)Math.Min(size,discard.Length);
                        input.ReadExactly(discard,0,take);
                        size -= take;
                    }
                }
                if (input.ReadByte() != '\n') throw new IOException("Invalid Git blob delimiter");
                yield return (path,bytes);
            }
            writer.GetAwaiter().GetResult();
            proc.WaitForExit();
            if (proc.ExitCode != 0) throw new IOException(errors.Result);
        }
        finally
        {
            if (!proc.HasExited) proc.Kill();
            try { writer.GetAwaiter().GetResult(); }
            catch (IOException) { /* Reader stopped early. */ }
        }
    }

    // Get paths and new object IDs together. A rename appears as a deletion and
    // an addition, so no similarity analysis or checkout is needed.
    public Dictionary<string,string> ReviewTree(CodeIndex basis,string sha,Options options,out string[] changed)
    {
        if(Worktree is {} tree&&tree.Id==sha){
            changed=tree.Paths.ToArray();
            if(basis.Tree==null||basis.DocumentsOnly)return IndexBlobs(sha,options);
            var local=tree.Apply(basis.Tree,options.Accepts);
            return local.Count>0?local:IndexBlobs(sha,options);
        }
        var rows=Run("diff","--no-ext-diff","--no-renames","--raw","--no-abbrev","-z",basis.Sha,sha,"--")
            .Split('\0',StringSplitOptions.RemoveEmptyEntries);
        changed=new string[rows.Length/2];
        var blobs=basis.Tree;
        Dictionary<string,string>? updated=null;
        bool reorder=false;
        List<string>? docs=null;
        for(int i=0;i<rows.Length;i+=2)
        {
            string path=changed[i/2]=rows[i+1];
            var fields=rows[i].Split(' ');
            bool regular=fields[1].StartsWith("100",StringComparison.Ordinal);
            if(IsMarkdown(path)||IsAssemblyFile(path))
            {
                docs??=new(DocumentFiles(basis.Sha));
                if(!regular) docs.Remove(path);
                else if(!docs.Contains(path)) docs.Add(path);
            }
            if(blobs==null || !options.Accepts(path)) continue;
            updated??=new(blobs,StringComparer.Ordinal);
            if(!regular) updated.Remove(path);
            else
            {
                reorder |= !updated.ContainsKey(path);
                updated[path]=fields[3];
            }
        }
        var result=updated??blobs;
        if(basis.DocumentsOnly || result==null || result.Count==0) return IndexBlobs(sha,options);
        var catalog=docs?.Order(StringComparer.Ordinal).ToArray() ?? DocumentFiles(basis.Sha);
        lock(documentFiles)
        {
            if(documentFiles.Count>=8 && !documentFiles.ContainsKey(sha)) documentFiles.Remove(documentFiles.Keys.First());
            documentFiles[sha]=catalog;
        }
        return reorder ? result.OrderBy(p=>p.Key,StringComparer.Ordinal).ToDictionary() : result;
    }

    public string[] ChangedPaths(string previous, string sha) =>
        Worktree?.Id==sha?Worktree.Paths.ToArray():
        Run("diff","--no-ext-diff","--no-renames","--name-only","-z",previous,sha,"--")
            .Split('\0',StringSplitOptions.RemoveEmptyEntries);

    public string Run(params string[] args) => Execute(null, null, false, args).Output;

    public bool IsAncestor(string ancestor, string descendant) =>
        Execute(null, null, true, "merge-base", "--is-ancestor", ancestor, descendant).ExitCode == 0;

    public IEnumerable<(string Value, bool Truncated)> ReadNulFields(params string[] args) =>
        ReadNulFields(CancellationToken.None,args);

    public IEnumerable<(string Value, bool Truncated)> ReadNulFields(CancellationToken token,params string[] args)
    {
        const int limit = 65536;
        using var process = Process.Start(StartInfo(args))!;
        using var closing = StopWithDesktop(process);
        process.StandardInput.Close();
        var errors = process.StandardError.ReadToEndAsync();
        using var cancel = StopProcess(process,token);
        var field = new StringBuilder();
        var buffer = new char[8192];
        bool truncated = false;
        try
        {
            int count;
            while ((count = process.StandardOutput.Read(buffer, 0, buffer.Length)) > 0)
            {
                int start = 0;
                while (start < count)
                {
                    int end = Array.IndexOf(buffer, '\0', start, count - start);
                    int length = (end < 0 ? count : end) - start;
                    int take = Math.Min(length, limit - field.Length);
                    field.Append(buffer, start, take);
                    truncated |= take < length;
                    if (end < 0) break;
                    yield return (field.ToString(), truncated);
                    field.Clear();
                    truncated = false;
                    start = end + 1;
                }
            }
            process.WaitForExit();
            token.ThrowIfCancellationRequested();
            if (process.ExitCode != 0) throw new InvalidOperationException(errors.Result);
            if (field.Length > 0) throw new IOException("Incomplete NUL-delimited Git output.");
        }
        finally
        {
            if (!process.HasExited) process.Kill();
        }
    }

    public (string Output, bool Truncated) RunLimited(int limit, params string[] args)
    {
        using var metric=AgentMetrics.Measure(AgentMetrics.Stage.Git);
        using var process = Process.Start(StartInfo(args))!;
        using var closing = StopWithDesktop(process);
        process.StandardInput.Close();
        var errors = process.StandardError.ReadToEndAsync();
        try
        {
            var buffer = new char[limit + 1];
            int length = process.StandardOutput.ReadBlock(buffer, 0, buffer.Length);
            if (length > limit) return (new string(buffer, 0, limit), true);
            process.WaitForExit();
            if (process.ExitCode != 0) throw new InvalidOperationException(errors.Result);
            return (new string(buffer, 0, length), false);
        }
        finally
        {
            if (!process.HasExited) process.Kill();
        }
    }

    internal ProcessStartInfo LocalReadInfo(params string[] args)
    {
        var info=StartInfo(args);
        // Also prevent implicit fetches on clients predating GIT_NO_LAZY_FETCH.
        info.Environment["GIT_ALLOW_PROTOCOL"]="";
        return info;
    }

    private ProcessStartInfo StartInfo(params string[] args)
    {
        var info = new ProcessStartInfo("git")
        {
            WorkingDirectory = directory, RedirectStandardInput = true, RedirectStandardOutput = true,
            RedirectStandardError = true, StandardOutputEncoding = Encoding.UTF8,
            UseShellExecute = false, CreateNoWindow = true
        };
        if (ReviewObjectsPath is {} alt && Directory.Exists(alt))
        {
            info.Environment.TryGetValue("GIT_ALTERNATE_OBJECT_DIRECTORIES",out var existing);
            info.Environment["GIT_ALTERNATE_OBJECT_DIRECTORIES"]=string.IsNullOrEmpty(existing) ? alt : existing+Path.PathSeparator+alt;
        }
        info.Environment["GIT_OPTIONAL_LOCKS"] = "0";
        info.Environment["GIT_NO_LAZY_FETCH"] = "1";
        info.Environment["GIT_TERMINAL_PROMPT"] = "0";
        foreach (var arg in args) info.ArgumentList.Add(arg);
        return info;
    }

    private CancellationTokenRegistration StopWithDesktop(Process process) => StopProcess(process,DesktopStop);

    private static CancellationTokenRegistration StopProcess(Process process,CancellationToken token) => token.Register(static state =>
    {
        var child=(Process)state!;
        try { if (!child.HasExited) child.Kill(entireProcessTree:true); }
        catch (Exception e) when (e is InvalidOperationException or System.ComponentModel.Win32Exception) { }
    },process);

    private (string Output, int ExitCode) Execute(string? author, string? date, bool allowFalse, params string[] args) =>
        Execute(CancellationToken.None, author, date, allowFalse, args);

    private (string Output, int ExitCode) Execute(CancellationToken token, string? author, string? date, bool allowFalse, params string[] args)
    {
        using var metric=AgentMetrics.Measure(AgentMetrics.Stage.Git);
        token.ThrowIfCancellationRequested();
        var info = StartInfo(args);
        if (author != null)
        {
            foreach (var role in new[] { "AUTHOR", "COMMITTER" })
            {
                info.Environment[$"GIT_{role}_NAME"] = author;
                info.Environment[$"GIT_{role}_EMAIL"] = author.Replace(" ", ".") + "@example.invalid";
                info.Environment[$"GIT_{role}_DATE"] = date;
            }
        }
        using var proc = Process.Start(info)!;
        using var closing = StopWithDesktop(proc);
        using var cancelling = StopProcess(proc, token);
        proc.StandardInput.Close();
        var error = proc.StandardError.ReadToEndAsync();
        string result = proc.StandardOutput.ReadToEnd();
        proc.WaitForExit();
        token.ThrowIfCancellationRequested();
        if (proc.ExitCode != 0 && !(allowFalse && proc.ExitCode == 1)) throw new InvalidOperationException(error.Result);
        return (args[0] is "ls-tree" or "diff" ? result : result.ReplaceLineEndings("\n"), proc.ExitCode);
    }

    public void Seed(string template)
    {
        if (Directory.Exists(Path.Combine(directory, ".git"))) return;
        Directory.CreateDirectory(directory);
        Run("init", "-b", "develop");
        Run("config", "core.autocrlf", "false");
        foreach (var source in Directory.EnumerateFiles(template, "*", SearchOption.AllDirectories))
        {
            string path = Path.GetRelativePath(template, source).Replace('\\','/');
            if (path.Split('/').Any(p => p is "bin" or "obj" or ".git")) continue;
            if (Path.GetExtension(source) is not (".cs" or ".csproj" or ".slnx")) continue;
            var dest = Path.Combine(directory, path);
            Directory.CreateDirectory(Path.GetDirectoryName(dest)!);
            File.WriteAllText(dest, File.ReadAllText(source).ReplaceLineEndings("\n"));
        }
        File.WriteAllText(Path.Combine(directory, ".gitignore"), "bin/\nobj/\n");
        void Commit(string who, int day, string message)
        {
            Run("add", ".");
            Execute(who, $"2026-12-{day:00}T12:00:00+03:00", false, "commit", "--no-gpg-sign", "-m", message);
        }
        string service = Path.Combine(directory, "Starfall.Core/Combat/DamageService.cs");
        string current = File.ReadAllText(service);
        string basic = current.Replace("using Starfall.Core.Events;\n", "")
            .Replace("    private readonly EventBus _events;\n\n", "")
            .Replace("        _events = events;", "")
            .Replace("DamageService(EventBus events)", "DamageService(Starfall.Core.Events.EventBus events)")
            .Replace("        _events.Publish(new DamageEvent(target, damage));\n", "");
        string WithoutArmor(string code) => Regex.Replace(code, @"        // Armor[^\n]*\n        var damage =[^\n]*", "        var damage = amount;");
        string WithoutGuard(string code) => Regex.Replace(code, @"        if \(target.IsDead[^\n]*\n            return 0;\n\n", "");
        File.WriteAllText(service, WithoutGuard(WithoutArmor(basic)));
        Commit("Alex Morgan", 2, "Add core combat and character systems");
        File.WriteAllText(service, WithoutGuard(WithoutArmor(current)));
        Commit("Mia Chen", 5, "Publish damage events through the event bus");
        File.WriteAllText(service, WithoutArmor(current));
        Commit("Noah Kim", 9, "Skip invalid damage and defeated targets");
        File.WriteAllText(service, current);
        Commit("Sofia Rossi", 14, "Account for armor when calculating damage");
    }

    public Revision[] History(string sha) =>
        Run("log", "-30", "--format=%h%x09%an%x09%as%x09%s", GitRevision(sha), "--").Split('\n', StringSplitOptions.RemoveEmptyEntries)
            .Select(line => line.Split('\t', 4)).Select(p => new Revision(p[0],p[1],p[2],p[3])).ToArray();

    public List<Annotation> Blame(string sha, string file, CancellationToken token = default)
    {
        List<Annotation> rows = [];
        string id = "", author = "", date = "", message = "";
        long authorTime = 0;
        foreach (var line in Execute(token, null, null, false, "--literal-pathspecs","blame", "--line-porcelain", sha, "--", file).Output.Split('\n'))
        {
            if (line.StartsWith('\t')) rows.Add(new(id[..Math.Min(7,id.Length)], author, date, message,id,authorTime));
            else if (line.StartsWith("author ")) author = line[7..];
            else if (line.StartsWith("author-time "))
            {
                if (long.TryParse(line.AsSpan(12),CultureInfo.InvariantCulture,out authorTime) &&
                    authorTime>=DateTimeOffset.MinValue.ToUnixTimeSeconds() && authorTime<=DateTimeOffset.MaxValue.ToUnixTimeSeconds())
                    date = DateTimeOffset.FromUnixTimeSeconds(authorTime).ToString("dd MMM", CultureInfo.InvariantCulture);
                else { authorTime=0; date=""; }
            }
            else if (line.StartsWith("summary ")) message = line[8..];
            else if (line.IndexOf(' ') == sha.Length && Uri.IsHexDigit(line[0]))
            {
                id=line[..sha.Length];
                author=date=message="";
                authorTime=0;
            }
        }
        return rows;
    }
}
