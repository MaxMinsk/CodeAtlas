using System.Text.Json;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;

// The Git tree owns both the assembly boundaries and the project-to-project references.
// An optional Editor profile supplies external metadata only.
sealed partial class UnityGraph
{
    private sealed record Definition(string Name, string[]? References, bool AutoReferenced = true, string[]? IncludePlatforms = null,
        bool OverrideReferences=false,string[]? PrecompiledReferences=null,bool NoEngineReferences=false);
    private sealed record Redirect(string Reference);
    private sealed class Unit(string name, string? path)
    {
        public string Name => name;
        public string? Path => path;
        public HashSet<string> Dependencies { get; private set; } = [];
        public HashSet<string> External { get; private init; } = [];
        public int Files;
        public long Lines;
        public bool Enabled=true;
        public string? Raw;
        public Definition? Config;
        public CSharpParseOptions Parse = null!;
        // File counts belong to the snapshot. Configuration can be shared
        // until a cycle needs to be broken for a newly active assembly.
        public Unit Fork() => new(Name,Path) { Dependencies=Dependencies, External=External, Parse=Parse,
            Raw=Raw,Config=Config,Enabled=Enabled };
        public void Cut(string dep)
        {
            Dependencies=new(Dependencies,StringComparer.Ordinal);
            Dependencies.Remove(dep);
        }
    }

    private readonly Dictionary<string,Unit> units = new(StringComparer.Ordinal);
    private readonly Dictionary<string,string?> folders = new(StringComparer.Ordinal);
    private readonly HashSet<string> assets = new(StringComparer.Ordinal) { "Assets/" };
    private readonly Dictionary<string,string?> projects = new(StringComparer.Ordinal);
    private readonly int configurationWarnings;
    private readonly bool cachedConfig, cachedProfile, review;
    private readonly List<string> warnings = [];
    private readonly UnityReferences? profile;
    private readonly UnityProjectInputs inputs=new();
    private UnityPlugins plugins=new();
    private UnityPackages packages=new();
    private bool Fallback => profile==null || profile.IsEditor;
    private readonly List<Unit> compilationOrder = [];
    private int textOnly;
    private int fallbackAssemblies,assembliesWithoutCore;
    public bool HasCycles { get; private set; }
    public string? ProfileKey => Fallback
        ? $"standalone-v1:{profile?.Key}:{plugins.Key}:{packages.Key}:{Environment.OSVersion.Platform}:{OperatingSystem.IsMacOS()}"
        : "bee-packages-v4:"+profile!.Key;
    public UnityHealth Health { get; private set; }
    public void ExportReferences(string path) =>
        (profile ?? throw new InvalidOperationException("Exporting Unity references requires --unity-refs.")).Export(path);
    private static string Folder(string path) => path[..(path.LastIndexOf('/')+1)];
    private const string Runtime = "Assembly-CSharp", Editor = "Assembly-CSharp-Editor";
    private const string VersionFile = "ProjectSettings/ProjectVersion.txt";

    private static bool Configuration(string p) => GitSource.IsAssemblyFile(p)
        || p.EndsWith(".asmdef.meta",StringComparison.OrdinalIgnoreCase)
        || p.EndsWith(".dll",StringComparison.OrdinalIgnoreCase) || p.EndsWith(".dll.meta",StringComparison.OrdinalIgnoreCase)
        || UnityProjectInputs.Accepts(p)
        || p.EndsWith(VersionFile,StringComparison.Ordinal);

    private void ReadConfiguration(GitSource git, string sha)
    {
        var json = new JsonSerializerOptions(JsonSerializerDefaults.Web) { AllowTrailingCommas = true, ReadCommentHandling = JsonCommentHandling.Skip };
        var ids = new Dictionary<string,string>(StringComparer.OrdinalIgnoreCase);
        var definitions = new Dictionary<string,Definition>();
        var redirects = new Dictionary<string,string>();
        var blobs=git.Blobs(sha,Configuration);
        foreach (var (path,id) in blobs)
            if (path.EndsWith(".dll",StringComparison.OrdinalIgnoreCase)||path.EndsWith(".dll.meta",StringComparison.OrdinalIgnoreCase))
                inputs.Plugins.Add(path,id);
        foreach (var path in inputs.Plugins.Keys) blobs.Remove(path);
        foreach (var (path,code) in git.ReadBlobs(blobs,1024))
        {
            if (UnityProjectInputs.Accepts(path))
            {
                inputs.Read(path,code,warnings);
                continue;
            }
            if (code == null) throw new InvalidDataException($"Cannot read Unity configuration in {path}");
            try
            {
                if (path==VersionFile || path.EndsWith("/"+VersionFile,StringComparison.Ordinal))
                {
                    assets.Add(path[..^VersionFile.Length]+"Assets/");
                    var folder=path[..^VersionFile.Length];
                    if (!Path.IsPathRooted(folder) && !folder.Contains('\\') && !folder.Split('/').Contains(".."))
                        projects[folder.Length==0?git.Root:Path.TrimEndingDirectorySeparator(Path.GetFullPath(folder,git.Root))]=UnityHealth.Version(code);
                }
                else if (path.EndsWith(".meta",StringComparison.OrdinalIgnoreCase))
                {
                    var guid = code.Split('\n').FirstOrDefault(l=>l.StartsWith("guid:",StringComparison.Ordinal))?[5..].Trim();
                    if (!string.IsNullOrEmpty(guid)) ids.Add(guid,path[..^5]);
                }
                else if (path.EndsWith(".asmref",StringComparison.OrdinalIgnoreCase))
                {
                    var redirect = JsonSerializer.Deserialize<Redirect>(code,json);
                    ArgumentException.ThrowIfNullOrWhiteSpace(redirect?.Reference);
                    redirects.Add(path,redirect.Reference);
                }
                else
                {
                    var def = JsonSerializer.Deserialize<Definition>(code,json);
                    ArgumentException.ThrowIfNullOrWhiteSpace(def?.Name);
                    definitions.Add(path,def);
                    units.Add(def.Name,new Unit(def.Name,path) { Config=def,Raw=code });
                    folders.Add(Folder(path),def.Name);
                }
            }
            catch (Exception e) when (e is ArgumentException or JsonException)
            {
                throw new InvalidDataException($"Invalid or duplicate Unity configuration at {path}: {e.Message}");
            }
        }

        string? Resolve(string key)
        {
            if (key.StartsWith("GUID:",StringComparison.OrdinalIgnoreCase))
                return ids.TryGetValue(key[5..],out var path) ? definitions.GetValueOrDefault(path)?.Name : null;
            return units.ContainsKey(key) ? key : null;
        }
        foreach (var (path,reference) in redirects)
        {
            var name = Resolve(reference);
            if (name == null) warnings.Add($"{path} → {reference} (unresolved)");
            if (!folders.TryAdd(Folder(path),name)) throw new InvalidDataException($"Multiple assembly boundaries at {path}");
        }
        var runtime = new Unit(Runtime,null);
        var editor = new Unit(Editor,null);
        foreach (var def in definitions.Values)
        {
            var unit = units[def.Name];
            foreach (var key in def.References ?? [])
            {
                if (string.IsNullOrWhiteSpace(key)) continue;
                if (Resolve(key) is {} target) unit.Dependencies.Add(target);
                else unit.External.Add(key);
            }
            if (def.AutoReferenced)
            {
                if (def.IncludePlatforms is not ["Editor"]) runtime.Dependencies.Add(def.Name);
                editor.Dependencies.Add(def.Name);
            }
        }
        editor.Dependencies.Add(Runtime);
        units.Add(Runtime,runtime);
        units.Add(Editor,editor);
        if (projects.Count==0) projects[git.Root]=null;
    }

    public UnityGraph(GitSource git, string sha, Options options, Action<UnityHealth>? report=null,
        UnityGraph? previous=null, string[]? changedPaths=null)
    {
        review=previous!=null;
        if (previous is { HasCycles:false } && changedPaths!=null && !changedPaths.Any(Configuration))
        {
            cachedConfig=true;
            folders=previous.folders;
            projects=previous.projects;
            inputs=previous.inputs;
            assets=previous.assets;
            warnings.AddRange(previous.warnings.Take(previous.configurationWarnings));
            foreach (var (name,unit) in previous.units) units.Add(name,unit.Fork());
        }
        else ReadConfiguration(git,sha);
        configurationWarnings=warnings.Count;
        UnityReferences? selected=null;
        var folderPath=options.UnityRefs;
        if (folderPath!=null && !projects.ContainsKey(Path.TrimEndingDirectorySeparator(folderPath)))
        {
            var resolved=DirectoryPaths.Resolve(folderPath);
            var comparison=OperatingSystem.IsWindows()?StringComparison.OrdinalIgnoreCase:StringComparison.Ordinal;
            folderPath=projects.Keys.FirstOrDefault(key=>string.Equals(DirectoryPaths.Resolve(key),resolved,comparison)) ?? folderPath;
        }
        Health=UnityHealth.Probe(projects,folderPath,out var candidate,out var firstResponses);
        report?.Invoke(Health);
        // Only use an exact Hub version automatically. Do not infer an arbitrary
        // DLL path from the checkout or pick the newest installed Editor.
        bool automatic=options.Desktop || options.UnityAuto;
        if (automatic && folderPath==null && Health.ProjectsWithEditorData>1)
        {
            Health=Health with { Failure="multipleProjects" };
            report?.Invoke(Health);
        }
        if (automatic && folderPath==null && candidate!=null)
        {
            // Ignore tracked build artifacts when rechecking a saved project.
            var relative=Path.GetRelativePath(git.Root,candidate).Replace('\\','/');
            var prefix=relative=="." ? "" : relative+"/";
            if (!File.Exists(Path.Combine(candidate,"unity-references.json")) &&
                git.Run("--literal-pathspecs","ls-tree","-z",git.GitRevision(sha),"--",prefix+"Library/Bee").Length==0)
                folderPath=candidate;
        }
        // Desktop remembers the imported project directory. Cleaning Library
        // should not make the saved project impossible to open.
        bool clearedImport=automatic && folderPath!=null && Health.EditorDags==0 &&
            projects.ContainsKey(Path.TrimEndingDirectorySeparator(folderPath)) &&
            !Path.Exists(Path.Combine(folderPath,"unity-references.json")) && UnityHealth.Modules(folderPath)==null;
        if (folderPath!=null && !clearedImport) Load(folderPath,options.UnityRefs!=null);
        if (automatic && (options.UnityRefs==null || clearedImport) && selected==null && UnityHealth.Installed(Health.EditorVersion) is {} installed)
            Load(installed,false);

        void Load(string path,bool required)
        {
            try
            {
                if (cachedConfig && previous?.profile is {} old && old.CanReuse(path,firstResponses))
                {
                    selected=old;
                    old.ReportMissing(warnings);
                    Health=old.Describe(Health);
                    return;
                }
                selected = new UnityReferences(path,units.Keys,warnings,(files,editor,rows,dags,missing)=>{
                    Health=Health with {MatchingResponseFiles=files,WithEditorDefine=editor,ReferenceRows=rows,
                        AttemptedDags=dags,MissingDlls=missing};
                    report?.Invoke(Health);
                });
                Health=selected.Describe(Health);
            }
            catch (Exception error) when (error is IOException or InvalidDataException or UnauthorizedAccessException
                or BadImageFormatException or ArgumentException)
            {
                var failure=error is UnauthorizedAccessException or IOException ? "unreadable" :
                    File.Exists(Path.Combine(path,"unity-references.json")) ? "invalidPack" :
                    Health.EditorDags==0 ? "noEditorDag" : "noMatchingProfiles";
                Health=Health with { Failure=failure };
                report?.Invoke(Health);
                if (required) throw;
            }
            report?.Invoke(Health);
        }
        profile=selected;
        cachedProfile=cachedConfig && profile!=null && ReferenceEquals(profile,previous?.profile);
        if (Fallback)
        {
            var names=units.Keys.ToHashSet(StringComparer.OrdinalIgnoreCase);
            plugins=cachedConfig && previous!.Fallback ? previous.plugins :
                UnityPlugins.Read(git,sha,names,warnings,inputs.Plugins);
        }
        if ((automatic || profile?.IsEditor==true) && (Fallback || (!review && !options.NoCache && !UsesPack)))
        {
            if (cachedConfig && previous!.Fallback && profile?.Key==previous.profile?.Key && previous.packages.Unchanged())
                packages=previous.packages;
            else
            {
                var requested=units.Values.SelectMany(u=>u.External).ToHashSet(StringComparer.OrdinalIgnoreCase);
                var precompiled=units.Values.SelectMany(u=>u.Config?.PrecompiledReferences??[])
                    .Where(n=>!string.IsNullOrEmpty(n)).Select(n=>Path.GetFileNameWithoutExtension(n))
                    .ToHashSet(StringComparer.OrdinalIgnoreCase);
                var local=UnityPackages.Resolve(inputs,Health.EditorVersion,profile?.Managed,git.Root,projects.Keys,options,
                    units.Keys.ToHashSet(StringComparer.OrdinalIgnoreCase),requested,precompiled,warnings);
                if (Fallback) packages=local;
            }
        }
        if (Fallback)
        {
            Health=Health with { GitDlls=plugins.Count, PackageDlls=packages.Count, CachedPackageDlls=packages.Cached };
        }
        if (cachedConfig && ReferenceEquals(profile,previous?.profile))
        {
            report?.Invoke(Health);
            return;
        }
        var common=UnityDefines.Base(Health.EditorVersion,inputs.Settings,options.Defines);
        var parse=new CSharpParseOptions(preprocessorSymbols:common);
        foreach (var u in units.Values)
        {
            if (!Fallback)
            {
                u.Enabled=true;
                u.Parse=new CSharpParseOptions(preprocessorSymbols:profile!.Defines(u.Name).Concat(options.Defines).Distinct());
                continue;
            }
            var defines=UnityDefines.ForAssembly(common,u.Raw,inputs.Versions,Health.EditorVersion);
            u.Enabled=UnityDefines.Enabled(u.Raw,defines);
            u.Parse=ReferenceEquals(defines,common)?parse:new CSharpParseOptions(preprocessorSymbols:defines);
        }
        report?.Invoke(Health);
    }

    public string? Owner(string file)
    {
        var paths=folders.GetAlternateLookup<ReadOnlySpan<char>>();
        var roots=assets.GetAlternateLookup<ReadOnlySpan<char>>();
        ReadOnlySpan<char> folder=file.AsSpan(0,file.LastIndexOf('/')+1);
        while (true)
        {
            if (paths.TryGetValue(folder,out var name)) return name!=null && units[name].Enabled ? name : null;
            if (roots.Contains(folder))
                return file.AsSpan(folder.Length-1).Contains("/Editor/",StringComparison.Ordinal) ? Editor : Runtime;
            if (folder.Length == 0) return null;
            folder=folder[..(folder[..^1].LastIndexOf('/')+1)];
        }
    }

    public CSharpParseOptions? ParseOptions(string file) => Owner(file) is {} name ? units[name].Parse : null;

    public void CountFiles(IEnumerable<SourceFile> files) => CountFiles(files.Select(file=>(file.Path,file.Lines)));

    public void CountFiles(IEnumerable<(string Path,string[] Lines)> files)
    {
        foreach (var (path,lines) in files)
        {
            if (Owner(path) is not {} name) { textOnly++; continue; }
            var unit=units[name];
            unit.Files++;
            // The viewer retains the empty split row after a final LF.
            // Only that row is synthetic. Interior blank lines still count.
            unit.Lines+=lines.Length-(lines.Length>0 && lines[^1].Length==0 ? 1 : 0);
        }
        OrderCompilations();
        foreach (var unit in Active)
        {
            if (profile?.HasCore(unit.Name)!=true) assembliesWithoutCore++;
            if (profile is { IsEditor:false } && !profile.Has(unit.Name))
            {
                fallbackAssemblies++;
                warnings.Add($"{unit.Name} uses fallback Editor settings.");
            }
            foreach (var dep in unit.Dependencies)
                if (units[dep].Files==0 && dep != Runtime)
                    warnings.Add($"{unit.Name} → {dep} (no indexed sources)");
        }
    }

    private void OrderCompilations()
    {
        // Both fresh indexes and cache hits count files before reporting the graph.
        var visited = new HashSet<string>(StringComparer.Ordinal);
        var visiting = new HashSet<string>(StringComparer.Ordinal);
        var pending = new Stack<(Unit Unit, string[] Dependencies, int Index)>();
        void Enter(Unit unit)
        {
            visited.Add(unit.Name);
            visiting.Add(unit.Name);
            pending.Push((unit, unit.Dependencies.Where(dep=>units[dep].Files>0).Order(StringComparer.Ordinal).ToArray(), 0));
        }

        foreach (var root in Active.OrderBy(unit=>unit.Name,StringComparer.Ordinal))
        {
            if (visited.Contains(root.Name)) continue;
            Enter(root);
            while (pending.TryPop(out var frame))
            {
                var (unit, dependencies, index) = frame;
                if (index == dependencies.Length)
                {
                    visiting.Remove(unit.Name);
                    compilationOrder.Add(unit);
                    continue;
                }

                var dep = dependencies[index];
                pending.Push((unit, dependencies, index+1));
                if (visiting.Contains(dep))
                {
                    HasCycles=true;
                    unit.Cut(dep);
                    warnings.Add($"{unit.Name} → {dep} (assembly cycle, reference skipped)");
                }
                else if (!visited.Contains(dep))
                    Enter(units[dep]);
            }
        }
    }

    private IEnumerable<Unit> Active => units.Values.Where(u=>u.Files>0);
    public IEnumerable<string> AssemblyOrder => Active.Select(unit=>unit.Name);
    internal int FileCount(string assembly) => units[assembly].Files;
    // compilationOrder is topological. AssemblyOrder instead determines stable
    // symbol IDs, so compute depths separately and never reorder that sequence.
    internal Dictionary<string,int> CompilationDepths()
    {
        var depths = new Dictionary<string,int>(StringComparer.Ordinal);
        foreach (var unit in compilationOrder)
        {
            int depth = 0;
            foreach (var dep in unit.Dependencies)
                if (units[dep].Files>0) depth = Math.Max(depth,depths[dep]+1);
            depths.Add(unit.Name,depth);
        }
        return depths;
    }
    public string[] ActiveNames => Active.Select(unit=>unit.Name).Order(StringComparer.Ordinal).ToArray();

    public bool CanCompareBee(UnityGraph basis) => profile!=null && basis.profile!=null &&
        Health.EditorVersion==basis.Health.EditorVersion && profile.SameCommonInputs(basis.profile);

    // Compare the inputs CodeAtlas actually gives Roslyn. The session has
    // already checked the compiler and the fingerprints of shared DLLs.
    // A changed path alone (e.g. ProjectSettings/EditorBuildSettings.asset)
    // does not imply that every compilation changed.
    public HashSet<string> ChangedCompilations(UnityGraph previous)
    {
        static IEnumerable<string> Inputs(UnityGraph graph,Unit u) =>
            u.Dependencies.Where(dep=>graph.units[dep].Files>0);
        var changed=new HashSet<string>(StringComparer.Ordinal);
        foreach (var unit in Active)
        {
            if (!previous.units.TryGetValue(unit.Name,out var old) || old.Files==0 ||
                unit.Path!=old.Path || !unit.Parse.Equals(old.Parse) || (Fallback && unit.Raw!=old.Raw) ||
                !unit.External.SetEquals(old.External) ||
                !Inputs(this,unit).SequenceEqual(Inputs(previous,old)) ||
                (profile!=null && !ReferenceEquals(profile,previous.profile) &&
                    !profile.Libraries(unit.Name,unit.External).SequenceEqual(previous.profile!.Libraries(unit.Name,old.External))))
                changed.Add(unit.Name);
        }
        foreach(var unit in previous.Active)
            if(!units.TryGetValue(unit.Name,out var current) || current.Files==0)changed.Add(unit.Name);
        return changed;
    }

    public HashSet<string> Dependents(IEnumerable<string> roots)
    {
        var dependents = Active.SelectMany(unit=>unit.Dependencies
            .Where(dep=>units[dep].Files>0)
            .Select(dep=>(Dependency:dep, Dependent:unit.Name)))
            .ToLookup(edge=>edge.Dependency, edge=>edge.Dependent, StringComparer.Ordinal);
        return Closure(roots, name=>dependents[name]);
    }

    public HashSet<string> Dependencies(IEnumerable<string> roots) =>
        Closure(roots, name=>units.TryGetValue(name,out var unit) && unit.Files>0
            ? unit.Dependencies.Where(dep=>units[dep].Files>0)
            : []);

    private static HashSet<string> Closure(IEnumerable<string> roots, Func<string,IEnumerable<string>> neighbors)
    {
        var result = new HashSet<string>(roots,StringComparer.Ordinal);
        var pending = new Stack<string>(result);
        while (pending.TryPop(out var name))
            foreach (var neighbor in neighbors(name))
                if (result.Add(neighbor)) pending.Push(neighbor);
        return result;
    }

    public bool UsesPack => profile?.IsPack == true;
    public string ProfileKind(string name) => profile switch {
        null => "git", { IsEditor:true } => "editor",
        _ when !profile.Has(name) => "fallback",
        _ => profile.HasCore(name) ? "matchedWithCore" : "matchedWithoutCore"
    };
    public MissingKind MissingReference(string? name)
    {
        if (name==null) return MissingKind.Unknown;
        if (units.ContainsKey(name)) return MissingKind.Source;
        if (profile?.HasPackage(name)==true || packages.Has(name) || plugins.Has(name)) return MissingKind.Package;
        if (name is "UnityEngine" or "UnityEditor" || name.StartsWith("UnityEngine.",StringComparison.Ordinal)
            || name.StartsWith("UnityEditor.",StringComparison.Ordinal)) return MissingKind.Engine;
        if (name is "netstandard" or "mscorlib" or "System" || name.StartsWith("System.",StringComparison.Ordinal))
            return MissingKind.Framework;
        return MissingKind.Other;
    }
    private bool MissingExternal(string name) => profile?.HasPackage(name)!=true && !plugins.Has(name) && !packages.Has(name);
    public sealed record AssemblySummary(int Assemblies,int Edges,int External,int TextOnly,int UnresolvedExternal,
        int ExcludedAssemblies,bool EditorRefs,int Warnings,int FallbackAssemblies,int AssembliesWithoutCore,
        bool CachedConfig,bool CachedProfile,int CachedAssemblies,int CachedFiles)
    {
        // --benchmark also exposes these counters in the original CLI format.
        public override string ToString() =>
            $"{{ assemblies = {Assemblies}, edges = {Edges}, external = {External}, textOnly = {TextOnly}, " +
            $"unresolvedExternal = {UnresolvedExternal}, excludedAssemblies = {ExcludedAssemblies}, " +
            $"editorRefs = {EditorRefs}, warnings = {Warnings}, fallbackAssemblies = {FallbackAssemblies}, " +
            $"assembliesWithoutCore = {AssembliesWithoutCore}, cachedConfig = {CachedConfig}, " +
            $"cachedProfile = {CachedProfile}, cachedAssemblies = {CachedAssemblies}, cachedFiles = {CachedFiles} }}";
    }
    public AssemblySummary Summary
    {
        get
        {
            var external=Active.SelectMany(u=>u.External).ToHashSet(StringComparer.Ordinal);
            return new(Active.Count(),Active.Sum(u=>u.Dependencies.Count(n=>units[n].Files>0)),external.Count,textOnly,
                external.Count(MissingExternal),units.Values.Count(u=>!u.Enabled),profile!=null,warnings.Count,
                fallbackAssemblies,assembliesWithoutCore,cachedConfig,cachedProfile,cachedAssemblies,cachedFiles);
        }
    }
    public IEnumerable<object> AgentAssemblies(string? name)
    {
        foreach(var unit in Active.OrderBy(u=>u.Name,StringComparer.Ordinal))
        {
            if(name!=null&&!unit.Name.Equals(name,StringComparison.OrdinalIgnoreCase))continue;
            if(name==null)yield return new {unit.Name,unit.Path,unit.Files,unit.Lines};
            else yield return new {unit.Name,unit.Path,unit.Files,unit.Lines,
                dependencies=unit.Dependencies.Where(n=>units[n].Files>0).Order(StringComparer.Ordinal),
                external=unit.External.Order(StringComparer.Ordinal),
                unresolvedExternal=unit.External.Where(MissingExternal).Order(StringComparer.Ordinal),
                unindexed=unit.Dependencies.Where(n=>units[n].Files==0).Order(StringComparer.Ordinal),
                dependents=Active.Where(u=>u.Dependencies.Contains(unit.Name)).Select(u=>u.Name).Order(StringComparer.Ordinal)};
        }
    }
    public object Details => new {
        warnings,
        assemblies=Active.OrderBy(u=>u.Name,StringComparer.Ordinal).Select(u=>new {
            u.Name, u.Path, u.Files, u.Lines, references=u.Dependencies.Where(n=>units[n].Files>0).Order(StringComparer.Ordinal),
            external=u.External.Order(StringComparer.Ordinal),
            unresolvedExternal=u.External.Where(MissingExternal).Order(StringComparer.Ordinal)
        })
    };

    public IEnumerable<CSharpCompilation> Compile(List<SyntaxTree> trees, IEnumerable<string> standard, Options options,
        CSharpCompilationOptions settings, HashSet<string>? required = null)
    {
        var sources = trees.ToLookup(t=>Owner(t.FilePath)!);
        var built = new Dictionary<string,CSharpCompilation>();
        var projectReferences = new Dictionary<string,MetadataReference>();
        var metadata = new Dictionary<string,MetadataReference>();
        MetadataReference Load(string path)
        {
            if (!metadata.TryGetValue(path,out var reference))
                metadata[path] = reference = MetadataReference.CreateFromFile(path);
            return reference;
        }
        foreach (var unit in compilationOrder)
        {
            if (required != null && !required.Contains(unit.Name)) continue;
            if (edited?.AssemblyName==unit.Name)
            {
                built.Add(unit.Name,edited);
                if (!review) branchCache.Retain(edited);
                edited=null;
                continue;
            }
            if (stable?.Contains(unit.Name)==true && borrow?.Get(unit.Name) is {} cached)
            {
                built.Add(unit.Name,cached);
                foreach (var reference in cached.ExternalReferences)
                {
                    if (reference is PortableExecutableReference { FilePath:{} path })
                        metadata.TryAdd(path,reference);
                    else if (reference is CompilationReference dep)
                        projectReferences.TryAdd(dep.Compilation.AssemblyName!,reference);
                }
                continue;
            }
            var paths = !Fallback ? profile!.Libraries(unit.Name,unit.External) :
                standard.Concat(profile!=null && unit.Config?.NoEngineReferences!=true ?
                    profile.Libraries(unit.Name,unit.External) : []);
            bool manual=unit.Config?.OverrideReferences==true;
            var selected=unit.Config?.PrecompiledReferences;
            if (Fallback) paths=paths.Concat(packages.Libraries(unit.External,manual,selected,unit.Path==null)
                .Where(p=>!plugins.Has(Path.GetFileNameWithoutExtension(p))));
            var refs = paths.Concat(options.Libraries).Distinct().Select(Load).ToList();
            if (Fallback) refs.AddRange(plugins.ForAssembly(manual,selected));
            foreach (string dep in unit.Dependencies)
            {
                if (units[dep].Files==0) continue;
                if (!projectReferences.TryGetValue(dep,out var reference))
                    projectReferences[dep] = reference = built[dep].ToMetadataReference();
                refs.Add(reference);
            }
            var compilation = CSharpCompilation.Create(unit.Name,sources[unit.Name],refs,settings);
            // Bind each assembly after its dependencies so Roslyn's lazy reference binding stays shallow.
            _ = compilation.Assembly;
            built[unit.Name] = compilation;
            if (!review) branchCache.Retain(compilation);
            // A branch restored from disk has no in-memory Roslyn context.
            // Lazily warm its verified unchanged dependencies on first use.
            if (review && stable?.Contains(unit.Name)==true) borrow?.Retain(compilation);
        }
        borrow=null;
        stable=null;
        return Active.Where(unit=>required == null || required.Contains(unit.Name))
            .Select(unit=>built[unit.Name]).ToArray();
    }
}
