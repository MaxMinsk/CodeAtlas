using System.Buffers.Binary;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

static class Desktop
{
    // Reserve stdout for the machine-readable protocol. Repository names and
    // console logs can contain newlines or use the legacy Windows code page.
    public static TextWriter Protocol { get; private set; } = TextWriter.Null;
    public static void StartProtocol()
    {
        Protocol=TextWriter.Synchronized(new StreamWriter(Console.OpenStandardOutput(),new UTF8Encoding(false)) { AutoFlush=true });
        Console.SetOut(TextWriter.Null);
    }

    private const string VersionPath="ProjectSettings/ProjectVersion.txt";
    private const string Heads="refs/heads/", Origin="refs/remotes/origin/";

    public static int PreferredPort(GitSource git)
    {
        string root=OperatingSystem.IsWindows()?git.Root.ToUpperInvariant():git.Root;
        var hash=SHA256.HashData(Encoding.UTF8.GetBytes(root));
        return 20000+(int)(BinaryPrimitives.ReadUInt32BigEndian(hash)%20000);
    }

    public static Socket BindLoopback(EndPoint endpoint)
    {
        try { return Bind(endpoint); }
        catch (SocketException ex) when (ex.SocketErrorCode is SocketError.AddressAlreadyInUse or SocketError.AccessDenied)
        { return Bind(new IPEndPoint(IPAddress.Loopback,0)); }

        static Socket Bind(EndPoint address)
        {
            var socket=new Socket(AddressFamily.InterNetwork,SocketType.Stream,ProtocolType.Tcp);
            try { socket.Bind(address); return socket; }
            catch { socket.Dispose(); throw; }
        }
    }

    public static (string Branch,string[] Names) RepositoryBranches(GitSource git)
    {
        const string format="--format=%(refname)%00%(symref)";
        var (output,limited)=git.RunLimited(2*1024*1024,"for-each-ref",format,"--",Heads,Origin);
        if (limited) throw new IOException("The branch list is too large.");
        var refs=new Dictionary<string,string>(StringComparer.Ordinal);
        foreach (var line in output.Split('\n',StringSplitOptions.RemoveEmptyEntries))
        {
            var fields=line.TrimEnd('\r').Split('\0',2);
            if (fields.Length!=2 || fields[1].Length!=0) continue;
            string reference=fields[0];
            if (reference.StartsWith(Heads,StringComparison.Ordinal)) refs[reference]=reference[Heads.Length..];
            else if (reference.StartsWith(Origin,StringComparison.Ordinal)) refs[reference]="origin/"+reference[Origin.Length..];
        }
        string[] preferences=[Origin+"develop",Heads+"develop",Origin+"main",Heads+"main"];
        string branch=preferences.Where(refs.ContainsKey).Select(reference=>refs[reference]).FirstOrDefault() ?? "HEAD";
        return (branch,refs.Values.Append(branch).Distinct(StringComparer.Ordinal).ToArray());
    }

    public static string Inspect(string path)
    {
        string requested=Path.GetFullPath(path,Environment.GetEnvironmentVariable("ATLAS_START_DIR") ?? Environment.CurrentDirectory);
        var git=GitSource.OpenDirectory(requested);
        var (branch,branches)=RepositoryBranches(git);
        string sha=git.Resolve(branch);
        bool IsCSharp(string file)=>file.EndsWith(".cs",StringComparison.OrdinalIgnoreCase);
        bool IsVersion(string file)=>file==VersionPath || file.EndsWith("/"+VersionPath,StringComparison.Ordinal);
        bool IsHint(string file)=>IsVersion(file) || file.EndsWith(".asmdef",StringComparison.OrdinalIgnoreCase);
        var tracked=git.Blobs(sha,file=>IsCSharp(file) || IsHint(file));
        var hints=tracked.Keys.Where(IsHint).ToArray();
        string? unityRefs=hints.Length==0 ? null : FindUnityRefs(git,sha,requested,hints,IsVersion);
        return JsonSerializer.Serialize(new { path=git.Root,name=git.Name,branch,branches,unity=hints.Length>0,unityRefs,
            github=ReviewHub.Detect(git,out _),files=tracked.Keys.Count(IsCSharp) });
    }

    private static string? FindUnityRefs(GitSource git,string sha,string requested,string[] hints,Func<string,bool> isVersion)
    {
        var projects=new HashSet<string>(StringComparer.Ordinal) { git.Root };
        foreach (string hint in hints)
        {
            string folder=isVersion(hint)?hint[..^VersionPath.Length].TrimEnd('/') : hint[..Math.Max(0,hint.LastIndexOf('/'))];
            while (folder.Length>0)
            {
                var absolute=Path.GetFullPath(folder,git.Root);
                if (Within(absolute,git.Root)) projects.Add(absolute);
                folder=folder[..Math.Max(0,folder.LastIndexOf('/'))];
            }
        }
        static bool HasEditorData(string project)
        {
            try { return UnityHealth.Dags(project).Length>0; }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return false; }
        }
        var imported=projects.Where(HasEditorData).ToHashSet(StringComparer.Ordinal);
        if (imported.Count>1 && imported.Count(p=>Within(requested,p))!=1) return null;
        foreach (string project in projects.OrderByDescending(p=>Within(requested,p)).ThenByDescending(p=>p.Length).ThenBy(p=>p,StringComparer.Ordinal))
        {
            foreach (string candidate in new[] { project,Path.Combine(project,"unity-refs"),Path.Combine(project,".atlas","unity-refs") })
            {
                if (!File.Exists(Path.Combine(candidate,"unity-references.json")) &&
                    !(candidate==project ? imported.Contains(project) : HasEditorData(candidate))) continue;
                try
                {
                    var options=Options.Parse(["--repo",git.Root,"--unity-refs",candidate]);
                    _=new UnityGraph(git,sha,options);
                    return candidate;
                }
                catch (Exception e) when (e is IOException or InvalidDataException or InvalidOperationException or
                    UnauthorizedAccessException or ArgumentException or JsonException) { }
            }
        }
        return null;
    }

    private static bool Within(string path,string parent)
    {
        string relative=Path.GetRelativePath(parent,path);
        return !Path.IsPathRooted(relative) && relative!=".." && !relative.StartsWith(".."+Path.DirectorySeparatorChar,StringComparison.Ordinal);
    }

    public static void StopOnStdinClose(IHostApplicationLifetime lifetime)
    {
        try
        {
            using var stdin=Console.OpenStandardInput();
            var buffer=new byte[256];
            while (stdin.Read(buffer)>0) { }
        }
        catch (IOException) { }
        lifetime.StopApplication();
    }
}
