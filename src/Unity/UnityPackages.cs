using System.Reflection.Metadata;
using System.Reflection.PortableExecutable;
using System.Security.Cryptography;
using System.Text.Json;
using System.Formats.Tar;
using System.IO.Compression;

// Optional metadata only. Never load an assembly into the runtime, execute a
// package script, or follow a local path/URL supplied by a package manifest.
sealed class UnityPackages
{
    private readonly Dictionary<string,string> files=new(StringComparer.OrdinalIgnoreCase);
    private readonly HashSet<string> plugins=new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string,string> hashes=new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string,(long Size,DateTime Changed)> inputs=[];
    public bool Unchanged()
    {
        try
        {
            foreach (var (path,stamp) in inputs)
            {
                var file=new FileInfo(path);
                if (!file.Exists || stamp!=(file.Length,file.LastWriteTimeUtc)) return false;
            }
            return true;
        }
        catch(Exception ex) when (Optional(ex)) { return false; }
    }
    public string Key { get; private set; }="";
    public int Count=>files.Count;
    public int Cached { get; private set; }
    public bool Has(string name)=>files.ContainsKey(name);
    public IEnumerable<string> Libraries(HashSet<string> external,bool manual,string[]? selected,bool predefined)
    {
        foreach (var (name,path) in files)
        {
            if (plugins.Contains(name))
            {
                if (manual ? selected?.Contains(name+".dll",StringComparer.OrdinalIgnoreCase)==true :
                    name!="nunit.framework" || external.Contains("UnityEngine.TestRunner")) yield return path;
            }
            else if (predefined || external.Contains(name)) yield return path;
        }
    }

    public static UnityPackages Resolve(UnityProjectInputs inputs,string? version,string? managed,string repo,
        IEnumerable<string> projects,Options options,HashSet<string> source,HashSet<string> requested,
        HashSet<string> precompiled,List<string> warnings)
    {
        var result=new UnityPackages();
        if (inputs.Versions.Count==0 && inputs.CacheKey(version)==null) return result;
        string? cache=options.NoCache || inputs.CacheKey(version) is not {} key ? null :
            Path.Combine(SnapshotStore.CacheRoot(options),"unity-packages",key);
        var packages=new List<string>();
        var scripts=new List<string>();
        var roots=new List<string>();
        string? templates=null;
        if (managed!=null && Path.GetFileName(managed)=="UnityEngine" && Directory.GetParent(managed)?.Parent is {} data)
        {
            roots.Add(Path.Combine(data.FullName,"Resources","PackageManager","BuiltInPackages"));
            templates=Path.Combine(data.FullName,"Resources","PackageManager","ProjectTemplates");
        }
        var user=Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        var global=Environment.GetEnvironmentVariable("UPM_CACHE_ROOT") ??
            (OperatingSystem.IsMacOS()?Path.Combine(user,"Library","Caches","Unity","upm"):
            OperatingSystem.IsWindows()?Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"Unity","cache","upm"):
            Path.Combine(user,".cache","Unity","upm"));
        foreach (var baseDir in new[]{Path.Combine(global,"packages"),Path.Combine(global,"..","packages")})
            if (Path.IsPathFullyQualified(baseDir)) roots.Add(Path.Combine(baseDir,"packages.unity.com"));
        foreach(var project in projects)
        {
            try
            {
                if (!inputs.MatchesImport(repo,project)) continue;
                roots.Add(Path.Combine(project,"Library","PackageCache"));
                scripts.Add(Path.Combine(project,"Library","ScriptAssemblies"));
            }
            catch (Exception ex) when (Optional(ex)) { warnings.Add("Cannot verify local package lock."); }
        }

        // Restrict script metadata to external assemblies actually referenced
        // by Git asmdefs. A project/source DLL must never mask a changed PR.
        var wanted=new HashSet<string>(requested,StringComparer.OrdinalIgnoreCase);
        wanted.UnionWith(precompiled);
        if (inputs.Versions.ContainsKey("com.unity.nuget.newtonsoft-json")) wanted.Add("Newtonsoft.Json");
        if (inputs.Versions.ContainsKey("com.unity.ext.nunit")) wanted.Add("nunit.framework");
        wanted.ExceptWith(source);
        wanted.ExceptWith(options.Libraries.Select(p=>Path.GetFileNameWithoutExtension(p)));
        if (wanted.Count==0) return result;
        foreach(var dir in scripts) TryScan(dir,false,false);
        if (cache!=null) TryScan(cache,false,true);
        foreach(var root in roots.Distinct())
        {
            try
            {
                if(!Directory.Exists(root)) continue;
                foreach(var dir in new DirectoryInfo(root).EnumerateDirectories())
                {
                    if ((dir.Attributes&FileAttributes.ReparsePoint)!=0) continue;
                    var name=dir.Name.Split('@')[0];
                    if (!inputs.Versions.TryGetValue(name,out var expected)) continue;
                    var manifest=new FileInfo(Path.Combine(dir.FullName,"package.json"));
                    if (!manifest.Exists || manifest.Length>1024*1024) continue;
                    try
                    {
                        using var json=JsonDocument.Parse(File.ReadAllBytes(manifest.FullName));
                        if (json.RootElement.GetProperty("name").GetString()==name &&
                            json.RootElement.GetProperty("version").GetString()==expected) packages.Add(dir.FullName);
                    }
                    catch (Exception ex) when (Optional(ex) || ex is JsonException or InvalidOperationException or KeyNotFoundException) { }
                }
            }
            catch(Exception ex) when (Optional(ex)) { warnings.Add("Cannot read one of the local Unity package directories."); }
        }
        foreach(var dir in packages) TryScan(dir,true,false);
        // Some Editor versions ship prebuilt runtime assemblies with project
        // templates. Never borrow a different package version from a template.
        if (templates!=null && wanted.Count>0)
            foreach(var (dir,allowed) in Templates(templates,packages,wanted,inputs.Versions))
                TryScan(dir,false,false,allowed);
        if (result.Count>0)
            result.Key=UnityProjectInputs.Digest(string.Join('\n',result.hashes.OrderBy(p=>p.Key,StringComparer.Ordinal)
                .Select(p=>p.Key+":"+p.Value+":"+result.plugins.Contains(p.Key))));
        return result;

        void TryScan(string dir,bool recursive,bool cached,HashSet<string>? allowed=null)
        {
            try
            {
                if (!Directory.Exists(dir) || wanted.Count==0) return;
                var scan=new EnumerationOptions {RecurseSubdirectories=recursive,MaxRecursionDepth=10,
                    AttributesToSkip=FileAttributes.ReparsePoint,IgnoreInaccessible=true};
                foreach(var file in new DirectoryInfo(dir).EnumerateFiles("*.dll",scan))
                {
                    var name=Path.GetFileNameWithoutExtension(file.Name);
                    if (!wanted.Contains(name) || allowed?.Contains(name)==false || file.Length is <128 or >33554432) continue;
                    if (recursive && Path.GetRelativePath(dir,file.FullName).Replace('\\','/').Split('/')
                        .Any(p=>p is "Tests" or "Samples~" or "Documentation~" or "Analyzers" or "AOT")) continue;
                    try
                    {
                        using var stream=file.OpenRead();
                        using var pe=new PEReader(stream,PEStreamOptions.LeaveOpen);
                        if(!pe.HasMetadata) continue;
                        var metadata=pe.GetMetadataReader();
                        if(!metadata.IsAssembly || !StringComparer.OrdinalIgnoreCase.Equals(name,
                            metadata.GetString(metadata.GetAssemblyDefinition().Name))) continue;
                        stream.Position=0;
                        var digest=Convert.ToHexStringLower(SHA256.HashData(stream));
                        if (cached && (!File.Exists(file.FullName+".sha256") ||
                            File.ReadAllText(file.FullName+".sha256")!=digest)) continue;
                        result.files[name]=file.FullName;
                        result.inputs[file.FullName]=(file.Length,file.LastWriteTimeUtc);
                        result.hashes[name]=digest;
                        if (recursive || (cached && !requested.Contains(name))) result.plugins.Add(name);
                        wanted.Remove(name);
                        if(cached) result.Cached++;
                        else if (cache!=null) Save(cache,file,stream,digest);
                    }
                    catch(Exception ex) when (Optional(ex)) { warnings.Add("Could not read or cache package metadata for "+name); }
                }
            }
            catch(Exception ex) when (Optional(ex)) { warnings.Add("Cannot read a local Unity package folder."); }
        }
    }
    private static IEnumerable<(string,HashSet<string>)> Templates(string root,List<string> packages,HashSet<string> wanted,
        Dictionary<string,string> versions)
    {
        var owners=new Dictionary<string,string>(StringComparer.OrdinalIgnoreCase);
        var scan=new EnumerationOptions { RecurseSubdirectories=true,MaxRecursionDepth=10,
            AttributesToSkip=FileAttributes.ReparsePoint,IgnoreInaccessible=true };
        var folders=Path.Combine(root,"libcache");
        if (!Directory.Exists(folders)) yield break;
        foreach(var package in packages)
        {
            if (Directory.GetParent(package)?.Name!="BuiltInPackages") continue;
            try
            {
                foreach(var file in Directory.EnumerateFiles(package,"*.asmdef",scan))
                {
                    var name=Path.GetFileNameWithoutExtension(file);
                    if (wanted.Contains(name)) owners[name]=Path.GetFileName(package);
                }
            }
            catch(Exception e) when (Optional(e)) { }
        }
        if(owners.Count==0) yield break;
        foreach(var template in new DirectoryInfo(folders).EnumerateDirectories("*",new EnumerationOptions
            { IgnoreInaccessible=true,AttributesToSkip=FileAttributes.ReparsePoint }).OrderBy(t=>t.Name,StringComparer.Ordinal))
        {
            var dir=Path.Combine(template.FullName,"ScriptAssemblies");
            if(!owners.Keys.Any(name=>wanted.Contains(name) && File.Exists(Path.Combine(dir,name+".dll")))) continue;
            var allowed=new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            try
            {
                using var stream=File.OpenRead(Path.Combine(root,template.Name+".tgz"));
                using var zip=new GZipStream(stream,CompressionMode.Decompress);
                using var tar=new TarReader(zip);
                while(tar.GetNextEntry() is {} entry)
                {
                    if (entry.Name!="package/ProjectData~/Packages/packages-lock.json" || entry.Length>1024*1024 ||
                        entry.DataStream==null) continue;
                    using var doc=JsonDocument.Parse(entry.DataStream);
                    var deps=doc.RootElement.GetProperty("dependencies");
                    foreach(var (name,pkg) in owners)
                        if (deps.TryGetProperty(pkg,out var dep) && dep.GetProperty("version").GetString()==versions[pkg])
                            allowed.Add(name);
                    break;
                }
            }
            catch(Exception e) when (Optional(e) || e is JsonException or InvalidOperationException or KeyNotFoundException) { continue; }
            if(allowed.Count>0) yield return (dir,allowed);
        }
    }
    private static bool Optional(Exception ex)=>ex is IOException or UnauthorizedAccessException or BadImageFormatException or InvalidDataException;
    private static void Save(string cache,FileInfo file,Stream stream,string digest)
    {
        Directory.CreateDirectory(cache);
        var dest=Path.Combine(cache,file.Name);
        if (File.Exists(dest) && new FileInfo(dest).Length==file.Length && File.Exists(dest+".sha256") &&
            File.ReadAllText(dest+".sha256")==digest)
        {
            using var existing=File.OpenRead(dest);
            if (Convert.ToHexStringLower(SHA256.HashData(existing))==digest) return;
        }
        var temp=dest+"."+Guid.NewGuid().ToString("N")+".tmp";
        try
        {
            stream.Position=0;
            using(var output=File.Create(temp))stream.CopyTo(output);
            File.Move(temp,dest,true);
            File.WriteAllText(temp,digest);
            File.Move(temp,dest+".sha256",true);
        }
        finally
        {
            try { File.Delete(temp); }
            catch(Exception error) when (Optional(error)) { }
        }
    }
}
