using Microsoft.CodeAnalysis.CSharp;

sealed class Options
{
    public string? Repository { get; private set; }
    public string? Ref { get; set; }
    public bool Demo => Repository == null;
    public bool Desktop { get; private set; }
    public int AutoFetch { get; private set; }
    public bool TextOnly { get; private set; }
    public bool Unity { get; private set; }
    public bool UnityAuto { get; private set; }
    public string? UnityRefs { get; private set; }
    public string? ExportUnityRefs { get; private set; }
    public bool Benchmark { get; private set; }
    public bool NoCache { get; private set; }
    public string? CacheDir { get; private set; }
    public int Port { get; private set; } = 5187;
    public int WatchPrs { get; private set; }
    public int Watch { get; private set; }
    public int MaxKiB { get; private set; } = 1024;
    public int IndexWorkers { get; private set; } = Math.Clamp(Environment.ProcessorCount / 2, 1, 4);
    public List<string> ReviewRepos { get; } = [];
    public bool Offline { get; private set; }
    public bool GithubGitAuth { get; private set; }
    public List<string> Includes { get; } = [];
    public List<string> Excludes { get; } = [];
    public List<string> Defines { get; } = [];
    public List<string> Libraries { get; } = [];
    public const string Help = """
        CodeAtlas (no arguments = Starfall demo)
        ./atlas /path/to/git/repo [options]
        dotnet run -c Release -- --repo /path/to/git/repo [options]
          --inspect-repo DIR   report local repository and Unity settings as JSON
          --desktop            serve a local repo on a preferred loopback port until stdin closes
          --auto-fetch 60      update origin tracking refs on this interval (desktop only)
          --ref develop        local ref, tag, SHA, origin/develop or HEAD
                               default: origin/develop, develop, HEAD (first available)
          --review-repo OWNER/NAME   add GitHub repository to review queue (repeatable)
          --offline            disable all remote GitHub and PR access
          --github-git-auth    use Git's configured GitHub account for this origin's API
          --include Assets     repository-relative directory or file (repeatable)
          --exclude Packages   exclude path (repeatable)
          --define A,B         additional C# preprocessor symbols
          --dll /path/to.dll   read assembly metadata for Roslyn (repeatable)
          --unity              build assembly graph from Git, no Editor required
          --unity-auto         use Desktop detection of local Editor and package metadata
          --unity-refs DIR     use a local Unity project, a pack or installed Editor modules
          --export-unity-refs DIR
                               save a portable reference pack from --unity-refs and exit
          --max-kib 1024       skip larger blobs
          --index-workers N    full semantic analysis parallelism, 1..16 (default: half the logical CPUs, up to 4)
          --text-only          only file and text search, no semantic graph
          --watch-prs 90       poll GitHub origin and prepare the two latest open PRs
                               in a separate local cache (30..86400 seconds, opt in)
          --watch 60           poll local ref in seconds (default: off outside demo)
          --cache-dir PATH     backend cache root (default: user cache directory)
          --no-cache           skip disk reads and writes, e.g. for cold benchmarks
          --benchmark          prepare the snapshot, print metrics and exit
          --port 5187          localhost port
        """;

    public static Options Parse(string[] args)
    {
        var o = new Options();
        bool explicitPort=false;
        string root = Environment.GetEnvironmentVariable("ATLAS_START_DIR") ?? Environment.CurrentDirectory;
        for (int i = 0; i < args.Length; i++)
        {
            string arg = args[i];
            string Value() => ++i < args.Length && !string.IsNullOrWhiteSpace(args[i])
                ? args[i] : throw new ArgumentException($"Missing value for {arg}");
            int Number(int min, int max) => int.TryParse(Value(), out var n) && n >= min && n <= max
                ? n : throw new ArgumentException($"{arg} expects an integer from {min} to {max}");
            string Prefix()
            {
                string p = Value().Replace('\\','/').TrimEnd('/');
                if (p.StartsWith("./")) p = p[2..];
                if (p.Length == 0 || p.StartsWith('/') || p.Split('/').Contains(".."))
                    throw new ArgumentException($"{arg} expects a path relative to the Git root");
                return p;
            }
            switch (arg)
            {
                case "--repo": o.Repository = Path.GetFullPath(Value(),root); break;
                case "--desktop": o.Desktop = true; break;
                case "--auto-fetch": o.AutoFetch = Number(1,86400); break;
                case "--ref": o.Ref = Value(); break;
                case "--include": o.Includes.Add(Prefix()); break;
                case "--exclude": o.Excludes.Add(Prefix()); break;
                case "--define":
                    foreach (string name in Value().Split(',',StringSplitOptions.TrimEntries))
                    {
                        if (!SyntaxFacts.IsValidIdentifier(name)) throw new ArgumentException("Invalid define: "+name);
                        o.Defines.Add(name);
                    }
                    break;
                case "--dll":
                    string dll = Path.GetFullPath(Value(),root);
                    if (!File.Exists(dll)) throw new ArgumentException("Missing assembly: "+dll);
                    o.Libraries.Add(dll);
                    break;
                case "--unity": o.Unity = true; break;
                case "--unity-auto": o.Unity = o.UnityAuto = true; break;
                case "--unity-refs": o.Unity = true; o.UnityRefs = Path.GetFullPath(Value(),root); break;
                case "--export-unity-refs": o.ExportUnityRefs = Path.GetFullPath(Value(),root); break;
                case "--review-repo":
                    string repo=Value();
                    if (!ReviewHub.ValidRepository(repo)) throw new ArgumentException("Expected GitHub OWNER/NAME");
                    o.ReviewRepos.Add(repo);
                    break;
                case "--offline": o.Offline=true; break;
                case "--github-git-auth": o.GithubGitAuth=true; break;
                case "--watch-prs": o.WatchPrs = Number(30,86400); break;
                case "--watch": o.Watch = Number(0,86400); break;
                case "--max-kib": o.MaxKiB = Number(1,65536); break;
                case "--index-workers": o.IndexWorkers = Number(1,16); break;
                case "--port": o.Port = Number(1024,65535); explicitPort=true; break;
                case "--text-only": o.TextOnly = true; break;
                case "--cache-dir": o.CacheDir = Path.GetFullPath(Value(),root); break;
                case "--no-cache": o.NoCache = true; break;
                case "--benchmark": o.Benchmark = true; break;
                default: throw new ArgumentException("Unknown option: "+arg);
            }
        }
        if (o.Desktop && (o.Demo || o.Benchmark || o.ExportUnityRefs!=null))
            throw new ArgumentException("--desktop requires --repo and runs in server mode");
        if (o.Desktop && explicitPort) throw new ArgumentException("--desktop selects its own port; omit --port");
        if (o.AutoFetch>0 && (!o.Desktop || o.Offline))
            throw new ArgumentException("--auto-fetch requires online desktop mode");
        if (o.GithubGitAuth && (o.Offline || o.Demo))
            throw new ArgumentException("--github-git-auth requires an online repository");
        if (o.WatchPrs>0 && (o.Demo || o.Offline || o.NoCache || o.Benchmark || o.ExportUnityRefs!=null))
            throw new ArgumentException("--watch-prs requires a local repository, network access and disk caching in server mode");
        if (o.ExportUnityRefs != null && (o.UnityRefs == null || o.Benchmark || o.Watch != 0))
            throw new ArgumentException("--export-unity-refs requires --unity-refs and runs separately from --watch or --benchmark");
        if (o.Unity && (o.Demo || o.TextOnly)) throw new ArgumentException("Unity analysis requires --repo and is incompatible with --text-only");
        if (o.Demo && o.Ref != null) throw new ArgumentException("--ref requires --repo");
        if (o.Demo && !args.Contains("--watch")) o.Watch = 15;
        return o;
    }

    public bool Accepts(string path) => path.EndsWith(".cs",StringComparison.OrdinalIgnoreCase) && InScope(path);

    public bool InScope(string path)
    {
        bool Matches(string p) => path == p || path.StartsWith(p+"/",StringComparison.Ordinal);
        return (Includes.Count == 0 || Includes.Any(Matches)) && !Excludes.Any(Matches);
    }
}
