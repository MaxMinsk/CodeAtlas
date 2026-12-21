using System.Text.Json;
using System.Security.Cryptography;
using System.Text;

// Data from the requested tree only, including projects below the Git root.
// Package paths/URLs are metadata, never instructions to fetch or access files.
sealed class UnityProjectInputs
{
    public Dictionary<string,string> Plugins { get; }=new(StringComparer.Ordinal);
    public List<string> Settings { get; }=[];
    public Dictionary<string,string> Versions { get; }=new(StringComparer.Ordinal);
    private readonly Dictionary<string,string> manifests=new(StringComparer.Ordinal);
    private readonly Dictionary<string,string> locks=new(StringComparer.Ordinal);
    private readonly HashSet<string> locked=new(StringComparer.Ordinal);
    private readonly HashSet<string> ambiguous=new(StringComparer.Ordinal);
    public static bool Accepts(string path) => Is(path,"Packages/manifest.json") ||
        Is(path,"Packages/packages-lock.json") || Is(path,"ProjectSettings/ProjectSettings.asset") ||
        (Is(path,"package.json") && !path.Contains("node_modules/",StringComparison.Ordinal));
    private static bool Is(string path,string suffix)=>path==suffix||path.EndsWith("/"+suffix,StringComparison.Ordinal);
    public static string Digest(string text)=>Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(text)));
    public static string FileKey(string text)=>Digest(text.ReplaceLineEndings("\n").Trim());

    public string? CacheKey(string? editorVersion)
    {
        if (editorVersion==null || locks.Count==0) return null;
        return Digest($"unity-packages-v1\n{editorVersion}\n{System.Runtime.InteropServices.RuntimeInformation.RuntimeIdentifier}\n"+
            string.Join('\n',locks.Concat(manifests).OrderBy(p=>p.Key,StringComparer.Ordinal).Select(p=>p.Key+":"+p.Value)));
    }

    public bool MatchesImport(string root,string project)
    {
        string prefix=Path.GetRelativePath(root,project).Replace('\\','/');
        prefix=prefix=="."?"":prefix+"/";
        string path=Path.Combine(project,"Packages","packages-lock.json");
        return locks.TryGetValue(prefix+"Packages/packages-lock.json",out string? key)
            && File.Exists(path) && new FileInfo(path).Length<=1024*1024 && FileKey(File.ReadAllText(path))==key;
    }

    public void Read(string path,string? code,List<string> warnings)
    {
        if (code==null) { warnings.Add("Skipped oversized Unity project metadata: "+path); return; }
        if (Is(path,"ProjectSettings/ProjectSettings.asset")) { Settings.Add(code); return; }
        try
        {
            using var json=JsonDocument.Parse(code,new JsonDocumentOptions{AllowTrailingCommas=true,CommentHandling=JsonCommentHandling.Skip});
            var root=json.RootElement;
            if (root.ValueKind!=JsonValueKind.Object) return;
            if (Is(path,"package.json"))
            {
                if (root.TryGetProperty("name",out var name) && name.ValueKind==JsonValueKind.String &&
                    root.TryGetProperty("version",out var ver) && ver.ValueKind==JsonValueKind.String)
                    Register(name.GetString()!,ver.GetString()!,false);
                return;
            }
            bool isLock=Is(path,"Packages/packages-lock.json");
            (isLock?locks:manifests)[path]=FileKey(code);
            if (!root.TryGetProperty("dependencies",out var deps)||deps.ValueKind!=JsonValueKind.Object) return;
            foreach (var dep in deps.EnumerateObject())
            {
                var value=dep.Value;
                if (isLock && (value.ValueKind!=JsonValueKind.Object || !value.TryGetProperty("version",out value))) continue;
                if (value.ValueKind==JsonValueKind.String) Register(dep.Name,value.GetString()!,isLock);
            }
        }
        catch (JsonException) { warnings.Add("Invalid package metadata: "+path); }
    }
    private void Register(string name,string version,bool isLock)
    {
        // A file: URL is not a version. Embedded packages declare theirs in package.json.
        if (version.Length is 0 or >128 || !char.IsAsciiDigit(version[0]) || ambiguous.Contains(name)) return;
        if (isLock && !locked.Add(name) && Versions.GetValueOrDefault(name)!=version)
        {
            ambiguous.Add(name);
            Versions.Remove(name);
        }
        else if (isLock || !locked.Contains(name)) Versions[name]=version;
    }
}
