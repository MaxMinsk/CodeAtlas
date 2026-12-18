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
    private readonly HashSet<string> missing = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string,string> dllNames = [];
    private int matchingFiles,editorFiles,referenceRows,attemptedDags;
    private readonly string? editorDagKind;
    public UnityHealth Describe(UnityHealth probe)
    {
        string Name(string path)=>dllNames.GetValueOrDefault(path) ?? Path.GetFileNameWithoutExtension(path);
        bool Core(string path)=>Name(path)=="UnityEngine.CoreModule";
        var libraries=profiles.Values.Append(fallback).SelectMany(p=>p.Libraries).Distinct().ToArray();
        return probe with {
            Source=IsPack?"pack":IsEditor?"editor":"bee",MatchedProfiles=profiles.Count,EditorDagKind=editorDagKind,
            MissingDlls=Math.Max(probe.MissingDlls,missing.Count),MissingEngineDlls=missing.Count(n=>n.StartsWith("UnityEngine.",StringComparison.OrdinalIgnoreCase)),
            PackageDlls=packages.Count,MetadataDlls=libraries.Length,
            CoreModule=libraries.Any(Core),EditorModule=libraries.Any(p=>Name(p) is "UnityEditor.CoreModule" or "UnityEditor"),
            ProfilesWithCore=profiles.Values.Count(p=>p.Libraries.Any(Core))
        };
    }
    public string Key { get; }
    public bool Has(string name) => profiles.ContainsKey(name);
    public bool HasCore(string name) => For(name).Libraries.Any(path=>
        (dllNames.GetValueOrDefault(path) ?? Path.GetFileNameWithoutExtension(path))=="UnityEngine.CoreModule");
    private Settings For(string name) => profiles.GetValueOrDefault(name,fallback);
    public IEnumerable<string> Defines(string name) => For(name).Defines;
    public IEnumerable<string> Libraries(string name, HashSet<string> external)
    {
        var settings = For(name);
        // GUIDs for dependencies outside Git cannot be mapped to names here.
        var predefined = name is "Assembly-CSharp" or "Assembly-CSharp-Editor";
        var implicitRefs = predefined || external.Any(k=>k.StartsWith("GUID:",StringComparison.OrdinalIgnoreCase));
        // Unity may have compiled only asmdefs in this checkout. For a new
        // predefined assembly, reuse package metadata already present in Bee.
        // Do not broaden dependencies of asmdefs or an existing Editor profile.
        IEnumerable<string> packageNames = predefined && !Has(name) ? packages.Keys : settings.PackageNames;
        var requested = implicitRefs ? packageNames.Concat(external) : external;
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
            foreach (var path in Directory.EnumerateFiles(managed,"*.dll"))
            {
                var name=Path.GetFileNameWithoutExtension(path);
                if ((name is "UnityEngine" or "UnityEditor" || name.StartsWith("UnityEngine.",StringComparison.Ordinal)
                    || name.StartsWith("UnityEditor.",StringComparison.Ordinal)) && !sourceAssemblies.Contains(name))
                    files.Add(path);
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
        }
        if (profiles.Count==0) throw new InvalidDataException("No matching Editor assemblies. Recompile the matching project in Unity or select a reference pack.");
        foreach (var dll in missing) warnings.Add("Missing Editor reference: "+dll);
        // A new asmdef in a PR may not have a response file in the local import yet.
        var sample = profiles.Values.MaxBy(p=>p.Libraries.Length)!;
        fallback = new Settings(sample.Defines,sample.Libraries,[]);
        Key = Fingerprint(files);
    }

    private void ReadDag(DirectoryInfo dag,string project,HashSet<string> names,SortedSet<string> files)
    {
        foreach (var rsp in UnityHealth.Responses(dag).OrderBy(f=>f.Name,StringComparer.Ordinal))
        {
            string name = Path.GetFileNameWithoutExtension(rsp.Name);
            if (!names.Contains(name)) continue;
            matchingFiles++;
            var defines = new HashSet<string>();
            var libs = new List<string>();
            var refs = new List<string>();
            files.Add(rsp.FullName);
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
                    if (File.Exists(path))
                    {
                        packages[target] = path;
                        refs.Add(target);
                        files.Add(path);
                    }
                    else missing.Add(dll);
                    continue;
                }
                if (sourceAssemblies.Contains(Path.GetFileNameWithoutExtension(dll))) continue;
                if (!File.Exists(path)) { missing.Add(dll); continue; }
                files.Add(path);
                libs.Add(path);
            }
            if (defines.Contains("UNITY_EDITOR")) editorFiles++;
            if (defines.Contains("UNITY_EDITOR") && libs.Count>0)
                profiles.Add(name,new Settings(defines.ToArray(),libs.ToArray(),refs.ToArray()));
        }
    }

    private static string Fingerprint(IEnumerable<string> files)
    {
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        foreach (string path in files)
        {
            using var input = File.OpenRead(path);
            hash.AppendData(SHA256.HashData(input));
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
