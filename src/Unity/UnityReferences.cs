using System.Security.Cryptography;
using System.Reflection.Metadata;
using System.Reflection.PortableExecutable;
using System.Text.Json;
using Microsoft.CodeAnalysis.CSharp;

// Read Editor metadata from a trusted local Bee project or a portable reference pack.
sealed class UnityReferences
{
    private const string ManifestName = "unity-references.json";
    private const string LibraryDirectory = "dlls";
    private const int PackVersion = 1;
    private static readonly JsonSerializerOptions PackJson = new(JsonSerializerDefaults.Web)
    {
        AllowDuplicateProperties = false,
        WriteIndented = true
    };
    private sealed record Settings(string[] Defines, string[] Libraries, string[] PackageNames);
    private sealed record Manifest(int Version, Dictionary<string,Settings> Profiles, Settings Fallback,
        Dictionary<string,string> Packages);
    private readonly Dictionary<string,Settings> profiles = [];
    private readonly Dictionary<string,string> packages = [];
    private readonly Settings fallback;
    private readonly HashSet<string> sourceAssemblies;
    private readonly string? beeProject;
    public bool IsPack => beeProject == null && !IsEditor;
    public bool IsEditor { get; }
    public string? Managed { get; }
    private readonly HashSet<string> missing = new(StringComparer.OrdinalIgnoreCase);
    private readonly HashSet<string> missingPaths = new(StringComparer.Ordinal);
    private readonly Dictionary<string,FileStamp> inputs = new(StringComparer.Ordinal);
    private readonly HashSet<string> responses = new(StringComparer.Ordinal);
    private readonly record struct FileStamp(long Length,DateTime Modified,DateTime Created)
    {
        public static FileStamp Of(FileInfo f) => new(f.Length,f.LastWriteTimeUtc,f.CreationTimeUtc);
    }
    private readonly Dictionary<string,string> dllNames = [];
    private int matchingFiles,editorFiles,referenceRows,attemptedDags;
    private readonly string? editorDagKind;
    private sealed record LibraryStats(int Count,bool Editor,bool FallbackCore,HashSet<string> CoreProfiles);
    private LibraryStats? summary;
    private LibraryStats Summary => summary ??= CountLibraries();
    private LibraryStats CountLibraries()
    {
        string Name(string path)=>dllNames.GetValueOrDefault(path) ?? Path.GetFileNameWithoutExtension(path);
        bool Core(string path)=>Name(path)=="UnityEngine.CoreModule";
        var libraries=profiles.Values.Append(fallback).SelectMany(p=>p.Libraries).Distinct().ToArray();
        return new(libraries.Length,libraries.Any(p=>Name(p) is "UnityEditor.CoreModule" or "UnityEditor"),
            fallback.Libraries.Any(Core),profiles.Where(p=>p.Value.Libraries.Any(Core)).Select(p=>p.Key).ToHashSet(StringComparer.Ordinal));
    }
    public UnityHealth Describe(UnityHealth probe)
    {
        return probe with {
            Source=IsPack?"pack":IsEditor?"editor":"bee",MatchedProfiles=profiles.Count,EditorDagKind=editorDagKind,
            MatchingResponseFiles=matchingFiles,WithEditorDefine=editorFiles,ReferenceRows=referenceRows,AttemptedDags=attemptedDags,
            MissingDlls=Math.Max(probe.MissingDlls,missing.Count),MissingEngineDlls=missing.Count(n=>n.StartsWith("UnityEngine.",StringComparison.OrdinalIgnoreCase)),
            PackageDlls=packages.Count,MetadataDlls=Summary.Count,
            CoreModule=Summary.FallbackCore || Summary.CoreProfiles.Count>0,EditorModule=Summary.Editor,
            ProfilesWithCore=Summary.CoreProfiles.Count
        };
    }
    public string Key { get; }
    public void ReportMissing(List<string> warnings)
    {
        foreach (var dll in missing) warnings.Add("Missing Editor reference: "+dll);
    }

    // A cached profile is only used for reviews of the same asmdef set. Keep
    // integrity checks for portable packs and reselect the active Bee DAG on
    // every snapshot, including when Unity has recently imported another DAG.
    public bool CanReuse(string project,FileInfo[] firstResponses)
    {
        if (IsEditor)
        {
            try
            {
                if (UnityHealth.Modules(project)!=Managed) return false;
                int count=0;
                foreach (var file in new DirectoryInfo(Managed!).EnumerateFiles("*.dll"))
                {
                    if (!EngineModule(file.FullName)) continue;
                    if (!inputs.TryGetValue(file.FullName,out var stamp) || stamp!=FileStamp.Of(file)) return false;
                    count++;
                }
                return count==inputs.Count;
            }
            catch(Exception e) when (e is IOException or UnauthorizedAccessException) { return false; }
        }
        if (beeProject!=project || attemptedDags!=1 || Path.Exists(Path.Combine(project,ManifestName))
            || UnityHealth.Modules(project)!=null) return false;
        try
        {
            int count=0;
            foreach (var f in firstResponses)
            {
                if (!sourceAssemblies.Contains(Path.GetFileNameWithoutExtension(f.Name))) continue;
                if (!responses.Contains(f.FullName) || inputs[f.FullName]!=FileStamp.Of(f)) return false;
                count++;
            }
            if (count!=responses.Count || missingPaths.Any(File.Exists)) return false;
            foreach (var (path,stamp) in inputs)
                if (!responses.Contains(path) && stamp!=FileStamp.Of(new FileInfo(path))) return false;
            return true;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            return false;
        }
    }
    public bool Has(string name) => profiles.ContainsKey(name);
    private bool EngineModule(string path)
    {
        var name=Path.GetFileNameWithoutExtension(path);
        return (name is "UnityEngine" or "UnityEditor" || name.StartsWith("UnityEngine.",StringComparison.Ordinal)
            || name.StartsWith("UnityEditor.",StringComparison.Ordinal)) && !sourceAssemblies.Contains(name);
    }
    public bool HasPackage(string name) => packages.ContainsKey(name);
    public bool HasCore(string name) => Has(name)?Summary.CoreProfiles.Contains(name):Summary.FallbackCore;
    private Settings For(string name) => profiles.GetValueOrDefault(name,fallback);
    public IEnumerable<string> Defines(string name) => For(name).Defines;
    public IEnumerable<string> Libraries(string name, HashSet<string> external)
    {
        var settings = For(name);
        var predefined = name is "Assembly-CSharp" or "Assembly-CSharp-Editor";
        // Bee injects package references (e.g. test runners) even for asmdefs
        // with only local references. Keep this unit's compiler inputs. Both
        // import paths exclude Git source assemblies, which the graph owns.
        // Only a new predefined assembly without an rsp gets all packages.
        IEnumerable<string> packageNames = predefined && !Has(name) ? packages.Keys : settings.PackageNames;
        var requested = packageNames.Concat(external);
        return settings.Libraries.Concat(requested.Where(packages.ContainsKey).Select(n=>packages[n]));
    }

    public UnityReferences(string project, IEnumerable<string> assemblies, List<string> warnings,Action<int,int,int,int,int>? progress=null)
    {
        var names = assemblies.ToHashSet(StringComparer.Ordinal);
        sourceAssemblies = names.ToHashSet(StringComparer.OrdinalIgnoreCase);
        if (Path.Exists(Path.Combine(project,ManifestName)))
        {
            (fallback,Key) = ReadPack(project);
            return;
        }

        var files = new SortedSet<string>(StringComparer.Ordinal);
        if (UnityHealth.Modules(project) is {} managed)
        {
            IsEditor=true;
            Managed=managed;
            foreach (var path in Directory.EnumerateFiles(managed,"*.dll"))
            {
                if (!EngineModule(path)) continue;
                files.Add(path);
                inputs[path]=FileStamp.Of(new FileInfo(path));
            }
            fallback=new Settings(["UNITY_EDITOR","UNITY_INCLUDE_TESTS"],files.ToArray(),[]);
            Key="editor:"+Fingerprint(files);
            return;
        }
        beeProject = project;
        var dags=UnityHealth.Dags(project);
        if (dags.Length==0) throw new InvalidDataException("No Editor Bee data. Select an imported Unity project, Editor version folder or reference pack.");
        foreach (var dag in dags)
        {
            attemptedDags++;
            ReadDag(dag,project,names,files);
            progress?.Invoke(matchingFiles,editorFiles,referenceRows,attemptedDags,missing.Count);
            if (profiles.Count>0)
            {
                editorDagKind=UnityHealth.EditorKind(dag);
                break;
            }
            files.Clear();
            packages.Clear();
            missing.Clear();
            inputs.Clear();
            responses.Clear();
            missingPaths.Clear();
        }
        if (profiles.Count==0) throw new InvalidDataException("No matching Editor assemblies. Recompile the matching project in Unity or select a reference pack.");
        ReportMissing(warnings);
        // A new asmdef in a PR may not have a response file in the local import yet.
        var sample = profiles.Values.MaxBy(p=>p.Libraries.Length)!;
        fallback = new Settings(sample.Defines,sample.Libraries,[]);
        Key = Fingerprint(files);
    }

    private void ReadDag(DirectoryInfo dag,string project,HashSet<string> names,SortedSet<string> files)
    {
        // Thousands of response files may reference the same DLL.
        bool Available(string path)
        {
            if (inputs.ContainsKey(path)) return true;
            if (missingPaths.Contains(path)) return false;
            var file=new FileInfo(path);
            if (!file.Exists)
            {
                missingPaths.Add(path);
                return false;
            }
            inputs[path]=FileStamp.Of(file);
            return true;
        }
        foreach (var rsp in UnityHealth.Responses(dag).OrderBy(f=>f.Name,StringComparer.Ordinal))
        {
            string name = Path.GetFileNameWithoutExtension(rsp.Name);
            if (!names.Contains(name)) continue;
            matchingFiles++;
            var defines = new HashSet<string>();
            var libs = new List<string>();
            var refs = new List<string>();
            files.Add(rsp.FullName);
            responses.Add(rsp.FullName);
            inputs[rsp.FullName]=FileStamp.Of(rsp);
            foreach (string line in File.ReadLines(rsp.FullName))
            {
                var row=line.Trim();
                if (row.Length==0 || row[0] is not ('-' or '/')) continue;
                var colon=row.IndexOf(':');
                if (colon<=1) continue;
                var flag=row[1..colon].ToLowerInvariant();
                var value=row[(colon+1)..].Trim().Trim('"');
                if (flag is "define" or "d")
                {
                    foreach (var symbol in value.Split([',',';'],StringSplitOptions.TrimEntries))
                        if (SyntaxFacts.IsValidIdentifier(symbol)) defines.Add(symbol);
                }
                if (flag is not ("r" or "reference") || value.Length==0) continue;
                referenceRows++;
                if (!OperatingSystem.IsWindows()) value=value.Replace("\\ "," ").Replace('\\','/');
                string path = Path.GetFullPath(value,project);
                string dll = Path.GetFileName(path);
                if (dll.EndsWith(".ref.dll",StringComparison.OrdinalIgnoreCase))
                {
                    string target = dll[..^8];
                    if (sourceAssemblies.Contains(target)) continue;
                    if (Available(path))
                    {
                        packages[target] = path;
                        refs.Add(target);
                        files.Add(path);
                    }
                    else missing.Add(dll);
                    continue;
                }
                if (sourceAssemblies.Contains(Path.GetFileNameWithoutExtension(dll))) continue;
                if (!Available(path)) { missing.Add(dll); continue; }
                files.Add(path);
                libs.Add(path);
            }
            if (defines.Contains("UNITY_EDITOR")) editorFiles++;
            if (defines.Contains("UNITY_EDITOR") && libs.Count>0)
                profiles.Add(name,new Settings(defines.ToArray(),libs.ToArray(),refs.ToArray()));
        }
    }

    // A PR can add or remove an asmdef that has its own local Bee response
    // file. Keep the hashes we already compute to verify the common inputs.
    private readonly Dictionary<string,byte[]> beeHashes=new(StringComparer.Ordinal);
    public bool SameCommonInputs(UnityReferences old)
    {
        if (beeProject==null || beeProject!=old.beeProject ||
            sourceAssemblies.SetEquals(old.sourceAssemblies)) return false;
        foreach (var (path,digest) in beeHashes)
            if (old.beeHashes.TryGetValue(path,out var prior) && !digest.AsSpan().SequenceEqual(prior)) return false;
        return true;
    }

    private string Fingerprint(IEnumerable<string> files)
    {
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        foreach (string path in files)
        {
            using var input = File.OpenRead(path);
            var digest=SHA256.HashData(input);
            hash.AppendData(digest);
            if (beeProject!=null) beeHashes.Add(path,digest);
        }
        return Convert.ToHexStringLower(hash.GetHashAndReset());
    }

    public void Export(string directory)
    {
        if (IsEditor) throw new InvalidDataException("Export requires Bee profiles or a portable pack.");
        string output = Path.TrimEndingDirectorySeparator(Path.GetFullPath(directory));
        if (Path.Exists(output)) throw new InvalidDataException("Reference pack destination already exists: "+output);
        string parent = Path.GetDirectoryName(output) ?? throw new InvalidDataException("Invalid reference pack destination.");
        var internalNames = new HashSet<string>(sourceAssemblies,StringComparer.OrdinalIgnoreCase);
        if (beeProject != null)
        {
            foreach (var language in new[] { "CSharp", "UnityScript", "Boo" })
                foreach (var suffix in new[] { "", "-Editor", "-firstpass", "-Editor-firstpass" })
                    internalNames.Add("Assembly-"+language+suffix);
            var enumeration = new EnumerationOptions { RecurseSubdirectories = true, AttributesToSkip = FileAttributes.ReparsePoint };
            var options = new JsonDocumentOptions { AllowTrailingCommas = true, CommentHandling = JsonCommentHandling.Skip };
            foreach (var folder in new[] { "Assets", "Packages" })
            {
                string root = Path.Combine(beeProject,folder);
                if (!Directory.Exists(root)) continue;
                foreach (var path in Directory.EnumerateFiles(root,"*.asmdef",enumeration))
                {
                    using var input = File.OpenRead(path);
                    using var asmdef = JsonDocument.Parse(input,options);
                    if (asmdef.RootElement.TryGetProperty("name",out var name) && name.ValueKind == JsonValueKind.String)
                        internalNames.Add(name.GetString()!);
                }
            }
        }

        Directory.CreateDirectory(parent);
        // Stage beside the destination so the final move stays on the same filesystem.
        string staging = Path.Combine(parent,".unity-refs-"+Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(staging);
        string dlldir = Path.Combine(staging,LibraryDirectory);
        var exported = new Dictionary<string,string?>();
        var hashes = new HashSet<string>();
        try
        {
            Directory.CreateDirectory(dlldir);
            string? Add(string path)
            {
                if (exported.TryGetValue(path,out var existing)) return existing;
                using var input = File.OpenRead(path);
                if (internalNames.Contains(AssemblyName(input))) return exported[path] = null;
                input.Position = 0;
                string hash = Convert.ToHexStringLower(SHA256.HashData(input));
                if (hashes.Add(hash))
                {
                    input.Position = 0;
                    using var destination = File.Open(Path.Combine(dlldir,hash+".dll"),FileMode.CreateNew);
                    input.CopyTo(destination);
                }
                return exported[path] = hash;
            }

            var packedPackages = new Dictionary<string,string>();
            foreach (var (name,path) in packages.OrderBy(p=>p.Key,StringComparer.Ordinal))
            {
                ValidateName(name);
                if (!internalNames.Contains(name) && Add(path) is {} hash) packedPackages.Add(name,hash);
            }
            Settings Pack(Settings settings) => new(
                settings.Defines.Order(StringComparer.Ordinal).ToArray(),
                settings.Libraries.Select(Add).OfType<string>().Distinct().ToArray(),
                settings.PackageNames.Where(packedPackages.ContainsKey).Distinct().ToArray());
            var packedProfiles = new Dictionary<string,Settings>();
            foreach (var (name,settings) in profiles.OrderBy(p=>p.Key,StringComparer.Ordinal))
            {
                ValidateName(name);
                packedProfiles.Add(name,Pack(settings));
            }
            using (var manifest = File.Create(Path.Combine(staging,ManifestName)))
                JsonSerializer.Serialize(manifest,new Manifest(PackVersion,packedProfiles,Pack(fallback),packedPackages),PackJson);
            Directory.Move(staging,output);
        }
        finally
        {
            if (Directory.Exists(staging))
            {
                if (Directory.Exists(dlldir))
                {
                    foreach (var file in Directory.EnumerateFiles(dlldir)) File.Delete(file);
                    Directory.Delete(dlldir);
                }
                File.Delete(Path.Combine(staging,ManifestName));
                Directory.Delete(staging);
            }
        }
    }

    private (Settings Fallback, string Key) ReadPack(string directory)
    {
        string file = Path.Combine(directory,ManifestName);
        Manifest manifest;
        byte[] manifestHash;
        try
        {
            RequireRegularPath(file,false);
            using var input = File.OpenRead(file);
            manifest = JsonSerializer.Deserialize<Manifest>(input,PackJson) ?? throw InvalidPack("Missing manifest");
            input.Position = 0;
            manifestHash = SHA256.HashData(input);
        }
        catch (JsonException error)
        {
            throw new InvalidDataException("Invalid Unity reference pack manifest.",error);
        }
        if (manifest.Version != PackVersion) throw InvalidPack("Unsupported manifest version");
        if (manifest.Profiles is not { Count: > 0 } || manifest.Fallback == null || manifest.Packages == null)
            throw InvalidPack("Missing manifest settings");

        string dlldir = Path.Combine(directory,LibraryDirectory);
        RequireRegularPath(dlldir,true);
        var checkedLibraries = new Dictionary<string,string?>();
        string? Load(string hash)
        {
            if (hash is not { Length: 64 } || hash.Any(c=>!(c is >= '0' and <= '9' or >= 'a' and <= 'f')))
                throw InvalidPack("Invalid DLL hash");
            if (checkedLibraries.TryGetValue(hash,out var existing)) return existing;
            string path = Path.Combine(dlldir,hash+".dll");
            RequireRegularPath(path,false);
            using var input = File.OpenRead(path);
            if (Convert.ToHexStringLower(SHA256.HashData(input)) != hash) throw InvalidPack("DLL integrity check failed");
            input.Position = 0;
            dllNames[path]=AssemblyName(input);
            return checkedLibraries[hash] = sourceAssemblies.Contains(dllNames[path]) ? null : path;
        }
        foreach (var (name,hash) in manifest.Packages)
        {
            ValidateName(name);
            if (Load(hash) is {} path && !sourceAssemblies.Contains(name)) packages.Add(name,path);
        }
        Settings Unpack(Settings settings)
        {
            if (settings?.Defines == null || settings.Libraries == null || settings.PackageNames == null ||
                settings.Defines.Any(d=>d == null || !SyntaxFacts.IsValidIdentifier(d)) ||
                settings.PackageNames.Any(n=>n == null || !manifest.Packages.ContainsKey(n)))
                throw InvalidPack("Invalid profile settings");
            return new Settings(settings.Defines,settings.Libraries.Select(Load).OfType<string>().ToArray(),
                settings.PackageNames.Where(packages.ContainsKey).ToArray());
        }
        foreach (var (name,settings) in manifest.Profiles)
        {
            ValidateName(name);
            var unpacked = Unpack(settings);
            if (sourceAssemblies.Contains(name)) profiles.Add(name,unpacked);
        }
        return (Unpack(manifest.Fallback),Convert.ToHexStringLower(manifestHash));
    }

    private static InvalidDataException InvalidPack(string message) =>
        new("Invalid Unity reference pack. "+message+".");

    private static void ValidateName(string name)
    {
        if (string.IsNullOrWhiteSpace(name) || name is "." or ".." ||
            name.Any(c=>char.IsControl(c) || c is '/' or '\\' or ':'))
            throw InvalidPack("Invalid assembly name");
    }

    private static void RequireRegularPath(string path, bool directory)
    {
        if (!Path.Exists(path)) throw InvalidPack("Missing "+Path.GetFileName(path));
        var attributes = File.GetAttributes(path);
        if ((attributes & (FileAttributes.ReparsePoint | FileAttributes.Device)) != 0 ||
            attributes.HasFlag(FileAttributes.Directory) != directory)
            throw InvalidPack("Invalid path for "+Path.GetFileName(path));
    }

    private static string AssemblyName(Stream input)
    {
        using var pe = new PEReader(input,PEStreamOptions.LeaveOpen);
        if (!pe.HasMetadata) throw InvalidPack("DLL has no managed metadata");
        var metadata = pe.GetMetadataReader();
        if (!metadata.IsAssembly) throw InvalidPack("DLL is not a managed assembly");
        return metadata.GetString(metadata.GetAssemblyDefinition().Name);
    }
}
