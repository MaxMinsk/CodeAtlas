using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.CodeAnalysis.CSharp;

// The fallback models an Editor session with the host's Standalone target.
// A real Bee response remains authoritative whenever one is available.
internal static class UnityDefines
{
    private sealed record VersionDefine(string? Name, string? Expression, string? Define);
    private sealed record Rules(string[]? IncludePlatforms, string[]? ExcludePlatforms,
        string[]? DefineConstraints, VersionDefine[]? VersionDefines);
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web)
        { AllowTrailingCommas=true, ReadCommentHandling=JsonCommentHandling.Skip };

    public static string[] Base(string? editorVersion, IEnumerable<string> projectSettingsTexts,
        IEnumerable<string> extras)
    {
        var host=OperatingSystem.IsWindows()?"WIN":OperatingSystem.IsMacOS()?"OSX":"LINUX";
        var result=new HashSet<string>(StringComparer.Ordinal) {
            "UNITY_EDITOR","UNITY_EDITOR_"+host,"UNITY_INCLUDE_TESTS","UNITY_STANDALONE",
            "UNITY_STANDALONE_"+host,"PLATFORM_STANDALONE","PLATFORM_STANDALONE_"+host,
            "ENABLE_MONO","DEBUG","TRACE","UNITY_ASSERTIONS","ENABLE_UNITY_COLLECTIONS_CHECKS",
            "ENABLE_PROFILER","UNITY_ENABLE_CHECKS",
            "CSHARP_7_OR_LATER","CSHARP_7_3_OR_NEWER"
        };
        if (Environment.Is64BitProcess)
            result.UnionWith(["UNITY_EDITOR_64","UNITY_64","PLATFORM_ARCH_64"]);
        if (Release.Parse(editorVersion) is {} v)
        {
            result.Add($"UNITY_{v.Major}");
            result.Add($"UNITY_{v.Major}_{v.Minor}");
            result.Add($"UNITY_{v.Major}_{v.Minor}_{v.Patch}");
            // Avoid inventing releases between Unity 2023 and Unity 6000.
            foreach (var (major,first,last) in ReleaseSeries)
                if (major<=v.Major)
                    for (int i=first;i<=(major==v.Major?Math.Min(99,v.Minor):last);i++)
                        result.Add($"UNITY_{major}_{i}_OR_NEWER");
            result.Add($"UNITY_{v.Major}_{v.Minor}_OR_NEWER");
        }
        foreach (var text in projectSettingsTexts)
            ReadSettings(text,result);
        result.UnionWith(extras);
        return result.Order(StringComparer.Ordinal).ToArray();
    }

    private static readonly (int,int,int)[] ReleaseSeries=[
        (5,3,6),(2017,1,4),(2018,1,4),(2019,1,4),(2020,1,3),(2021,1,3),(2022,1,3),(2023,1,3),(6000,0,6)
    ];

    private static void ReadSettings(string text,HashSet<string> result)
    {
        using var reader=new StringReader(text);
        int level=-1;
        string? map=null,compatibility=null,standalone=null;
        while (reader.ReadLine() is {} line)
        {
            var value=line.TrimStart();
            if (value.Length==0 || value.StartsWith('#')) continue;
            int indent=line.Length-value.Length;
            if (indent<=level) map=null;
            var parts=value.Split(':',2);
            if (parts.Length!=2) continue;
            string key=parts[0].Trim(),setting=parts[1].Trim().Trim('"','\'');
            if (key is "scriptingDefineSymbols" or "apiCompatibilityLevelPerPlatform")
            {
                map=key;
                level=indent;
                continue;
            }
            if (key=="activeInputHandler")
            {
                if (setting is "1" or "2") result.Add("ENABLE_INPUT_SYSTEM");
                if (setting is "0" or "2") result.Add("ENABLE_LEGACY_INPUT_MANAGER");
            }
            if (key=="apiCompatibilityLevel") compatibility=setting;
            if (key is not ("Standalone" or "1")) continue;
            if (map=="apiCompatibilityLevelPerPlatform") standalone=setting;
            if (map!="scriptingDefineSymbols") continue;
            foreach (string name in setting.Split(';',StringSplitOptions.TrimEntries))
                if (SyntaxFacts.IsValidIdentifier(name)) result.Add(name);
        }
        if ((standalone??compatibility)=="6")
        {
            result.UnionWith(["NET_STANDARD","NETSTANDARD","NET_STANDARD_2_0"]);
            if (result.Contains("UNITY_2021_2_OR_NEWER")) result.UnionWith(["NET_STANDARD_2_1","NETSTANDARD2_1"]);
            else result.Add("NETSTANDARD2_0");
        }
        if ((standalone??compatibility)=="3")
            result.UnionWith(["NET_4_6","NET_UNITY_4_8","NET_UNITY"]);
    }

    public static string[] ForAssembly(string[] common,string? asmdefJson,
        IReadOnlyDictionary<string,string> packages,string? editorVersion)
    {
        if (asmdefJson==null || !asmdefJson.Contains("versionDefines",StringComparison.OrdinalIgnoreCase) ||
            JsonSerializer.Deserialize<Rules>(asmdefJson,Json)?.VersionDefines is not { Length:>0 } rules) return common;
        HashSet<string>? local=null;
        foreach (var rule in rules)
        {
            if (rule?.Name==null || rule.Define==null || !SyntaxFacts.IsValidIdentifier(rule.Define)) continue;
            var actual=rule.Name=="Unity"?editorVersion:packages.GetValueOrDefault(rule.Name);
            if (actual==null || !Matches(actual,rule.Expression)) continue;
            (local??=new(common,StringComparer.Ordinal)).Add(rule.Define);
        }
        return local==null?common:local.Order(StringComparer.Ordinal).ToArray();
    }

    public static bool Enabled(string? asmdefJson,string[] defines)
    {
        if (asmdefJson==null || JsonSerializer.Deserialize<Rules>(asmdefJson,Json) is not {} rules) return true;
        if (rules.IncludePlatforms is { Length:>0 } include && !include.Contains("Editor",StringComparer.OrdinalIgnoreCase))
            return false;
        if (rules.ExcludePlatforms?.Contains("Editor",StringComparer.OrdinalIgnoreCase)==true) return false;
        if (rules.DefineConstraints is not { Length:>0 } constraints) return true;
        var available=defines.ToHashSet(StringComparer.Ordinal);
        foreach (var row in constraints)
        {
            if (string.IsNullOrWhiteSpace(row)) return false;
            bool anyPresent=false,hasNegative=false,anyExcluded=false;
            foreach (var term in row.Split("||",StringSplitOptions.TrimEntries))
            {
                bool negative=term.StartsWith('!');
                string name=negative?term[1..].Trim():term;
                if (!SyntaxFacts.IsValidIdentifier(name)) return false;
                if (negative)
                {
                    hasNegative=true;
                    anyExcluded |= available.Contains(name);
                }
                else anyPresent |= available.Contains(name);
            }
            // Each row must match. A group of negative terms requires all of
            // them to be absent, unless a positive alternative matched.
            if (!anyPresent && (!hasNegative || anyExcluded)) return false;
        }
        return true;
    }

    private static bool Matches(string version,string? expression)
    {
        if (string.IsNullOrWhiteSpace(expression)) return true;
        if (Release.Parse(version) is not {} actual) return false;
        string range=expression.Trim();
        if (range[0] is not ('[' or '('))
            return Release.Parse(range) is {} min && actual.CompareTo(min)>=0;
        if (range.Length<3 || range[^1] is not (']' or ')')) return false;
        var bounds=range[1..^1].Split(',',StringSplitOptions.TrimEntries);
        if (bounds.Length==1)
            return range[0]=='[' && range[^1]==']' && Release.Parse(bounds[0]) is {} exact && actual.CompareTo(exact)==0;
        if (bounds.Length!=2 || bounds[0].Length+bounds[1].Length==0) return false;
        return (bounds[0]=="" || (Release.Parse(bounds[0]) is {} lo && actual.CompareTo(lo)>=(range[0]=='['?0:1)))
            && (bounds[1]=="" || (Release.Parse(bounds[1]) is {} hi && actual.CompareTo(hi)<=(range[^1]==']'?0:-1)));
    }

    private readonly record struct Release(int Major,int Minor,int Patch,int Phase,int Build,string Pre)
    {
        // Package SemVer and Unity Editor versions (e.g. 6000.0.11f1).
        private static readonly Regex Form=new(
            @"^([0-9]{1,9})(?:\.([0-9]{1,9}))?(?:\.([0-9]{1,9}))?(?:([abfp])([0-9]{1,9})|-([A-Za-z0-9.-]+))?(?:\+[A-Za-z0-9.-]+)?$",
            RegexOptions.CultureInvariant | RegexOptions.NonBacktracking);

        public static Release? Parse(string? value)
        {
            if (value==null || value.Length>256 || Form.Match(value.Trim()) is not { Success:true } match) return null;
            int Number(int i) => match.Groups[i].Success?int.Parse(match.Groups[i].Value):0;
            int phase=match.Groups[4].Value switch { "a"=>0,"b"=>1,"p"=>3,_=>2 };
            return new(Number(1),Number(2),Number(3),phase,Number(5),match.Groups[6].Value);
        }

        public int CompareTo(Release other)
        {
            int main=(Major,Minor,Patch,Phase,Build).CompareTo((other.Major,other.Minor,other.Patch,other.Phase,other.Build));
            if (main!=0) return main;
            if (Pre==other.Pre) return 0;
            if (Pre=="" || other.Pre=="") return Pre==""?1:-1;
            var a=Pre.Split('.');
            var b=other.Pre.Split('.');
            for (int i=0;i<Math.Min(a.Length,b.Length);i++)
            {
                if (a[i]==b[i]) continue;
                bool x=int.TryParse(a[i],out int left),y=int.TryParse(b[i],out int right);
                if (x!=y) return x?-1:1;
                return x?left.CompareTo(right):string.CompareOrdinal(a[i],b[i]);
            }
            return a.Length.CompareTo(b.Length);
        }
    }
}
