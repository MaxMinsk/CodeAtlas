using System.Reflection.Metadata;
using System.Reflection.PortableExecutable;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using Microsoft.CodeAnalysis;

// Only Roslyn metadata is retained. Never load a plugin, its analyzers or
// generators into the process, and never resolve a DLL against the checkout.
sealed class UnityPlugins
{
    private sealed record Plugin(string File,bool Explicit,PortableExecutableReference Reference);
    private readonly List<Plugin> plugins=[];
    private static readonly StringComparer Names=StringComparer.OrdinalIgnoreCase;
    private readonly HashSet<string> names=new(Names);
    public int Count=>plugins.Count;
    public string Key { get; private set; }="";
    public bool Has(string name)=>names.Contains(name) ||
        (name.EndsWith(".dll",StringComparison.OrdinalIgnoreCase) && names.Contains(name[..^4]));

    public IEnumerable<PortableExecutableReference> ForAssembly(bool overrideReferences,string[]? precompiledReferences)
    {
        foreach (var plugin in plugins)
            if (overrideReferences ? precompiledReferences?.Contains(plugin.File,Names)==true : !plugin.Explicit)
                yield return plugin.Reference;
    }

    public static UnityPlugins Read(GitSource git,string sha,HashSet<string> sourceAssemblies,List<string> warnings,
        IReadOnlyDictionary<string,string>? blobIds=null)
    {
        const StringComparison ignoreCase=StringComparison.OrdinalIgnoreCase;
        blobIds??=git.Blobs(sha,p=>p.EndsWith(".dll",ignoreCase)||p.EndsWith(".dll.meta",ignoreCase));
        if (blobIds.Count==0) return new();
        try { return ReadAvailable(git,sourceAssemblies,warnings,blobIds); }
        catch (IOException)
        {
            warnings.Add("Git plugin objects are unavailable. Check that the clone contains its DLLs and importer metadata.");
            return new();
        }
    }

    private static UnityPlugins ReadAvailable(GitSource git,HashSet<string> sourceAssemblies,List<string> warnings,
        IReadOnlyDictionary<string,string> blobIds)
    {
        const StringComparison ignoreCase=StringComparison.OrdinalIgnoreCase;
        var result=new UnityPlugins();
        var reserved=new HashSet<string>(sourceAssemblies,Names) { "mscorlib","netstandard","UnityEngine","UnityEditor" };
        var runtime=Path.GetDirectoryName(typeof(object).Assembly.Location);
        foreach (string file in ((string?)AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES")??"").Split(Path.PathSeparator))
            if (Path.GetDirectoryName(file)==runtime) reserved.Add(Path.GetFileNameWithoutExtension(file));
        bool Reserved(string name)=>reserved.Contains(name)||name.StartsWith("UnityEngine.",ignoreCase)||name.StartsWith("UnityEditor.",ignoreCase);

        var dlls=new Dictionary<string,string>(StringComparer.Ordinal);
        var meta=new Dictionary<string,string>(StringComparer.Ordinal);
        foreach (var (path,id) in blobIds)
        {
            if (!path.EndsWith(".dll",ignoreCase)||path.EndsWith(".ref.dll",ignoreCase)||
                path.Split('/').Any(s=>s is "Library" or "Temp" or "bin" or "obj")||
                Reserved(Path.GetFileNameWithoutExtension(path))) continue;
            dlls.Add(path,id);
            if (blobIds.TryGetValue(path+".meta",out var importer)) meta.Add(path+".meta",importer);
        }
        if (dlls.Count==0) return result;
        var explicitOnly=new HashSet<string>(StringComparer.Ordinal);
        foreach (var (path,code) in git.ReadBlobs(meta,128,strictText:true))
        {
            string dll=path[..^5];
            if (code==null || !EditorEnabled(code,out bool manual)) dlls.Remove(dll);
            else if (manual) explicitOnly.Add(dll);
        }

        // Read the assembly identity, not just the filename. Conflicting
        // versions of one assembly are ambiguous without a compiler profile.
        var candidates=new Dictionary<string,Plugin>(Names);
        var ambiguous=new HashSet<string>(Names);
        foreach (var (path,bytes) in git.ReadBlobBytes(dlls,32*1024,256L*1024*1024))
        {
            if (bytes==null) { warnings.Add($"Git plugin size limit exceeded: {path}"); continue; }
            if (!bytes.AsSpan().StartsWith("MZ"u8)) continue; // Includes Git LFS pointers.
            try
            {
                var image=ImmutableCollectionsMarshal.AsImmutableArray(bytes);
                using var pe=new PEReader(image);
                if (!pe.HasMetadata) continue;
                var metadata=pe.GetMetadataReader();
                if (!metadata.IsAssembly) continue;
                var name=metadata.GetString(metadata.GetAssemblyDefinition().Name);
                if (string.IsNullOrWhiteSpace(name)||Reserved(name)) continue;
                bool manual=explicitOnly.Contains(path);
                if (candidates.TryGetValue(name,out var other))
                {
                    if ((dlls[other.Reference.FilePath!]!=dlls[path] || other.Explicit!=manual) && ambiguous.Add(name))
                        warnings.Add($"Multiple Git plugins provide {name}. Supply a matching Unity reference profile.");
                    continue;
                }
                var reference=MetadataReference.CreateFromImage(image,filePath:path);
                candidates.Add(name,new(Path.GetFileName(path),manual,reference));
            }
            catch (Exception e) when (e is BadImageFormatException or InvalidOperationException or ArgumentException or IOException or OverflowException)
            {
                warnings.Add($"Invalid Git plugin metadata: {path}");
            }
        }
        using var hash=IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        foreach (var (name,plugin) in candidates.OrderBy(p=>p.Key,StringComparer.Ordinal))
        {
            if (ambiguous.Contains(name)) continue;
            result.plugins.Add(plugin);
            result.names.Add(name);
            result.names.Add(Path.GetFileNameWithoutExtension(plugin.File));
            string path=plugin.Reference.FilePath!;
            hash.AppendData(Encoding.UTF8.GetBytes($"{path}\0{dlls[path]}\0{meta.GetValueOrDefault(path+".meta")}\0"));
        }
        if (result.Count!=0) result.Key=Convert.ToHexStringLower(hash.GetHashAndReset());
        return result;
    }

    // Unity's default importer may set Any.enabled=1 and Editor.enabled=0.
    // In that mode the explicit "Exclude Editor" setting is decisive.
    private static bool EditorEnabled(string text,out bool manual)
    {
        manual=false;
        bool? any=null,editor=null;
        bool excluded=false,compatible=true;
        string platform="";
        foreach (var raw in text.Split('\n'))
        {
            string row=raw.Trim();
            if (row=="- RoslynAnalyzer") return false;
            int colon=row.IndexOf(':');
            if (colon<0) continue;
            string key=row[..colon],value=row[(colon+1)..].Trim();
            bool enabled=value is "1" or "true";
            switch (key)
            {
                case "isExplicitlyReferenced": manual=enabled; break;
                case "Exclude Editor": excluded=enabled; break;
                case "- first": platform=""; break;
                case "Any" or "Editor": platform=key; break;
                case "enabled" when platform=="Editor": editor=enabled; break;
                case "enabled" when platform=="Any": any=enabled; break;
                case "OS" when platform=="Editor":
                    compatible=value switch {
                        "Windows"=>OperatingSystem.IsWindows(), "OSX"=>OperatingSystem.IsMacOS(),
                        "Linux"=>OperatingSystem.IsLinux(), _=>true
                    };
                    break;
            }
        }
        return compatible && !excluded && (any==true || (editor??any??true));
    }
}
