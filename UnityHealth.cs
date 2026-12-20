using System.Text.RegularExpressions;

// This record is also exported in the shareable report. Keep paths, assembly
// names, compiler text and user-defined symbols out of it.
sealed record UnityHealth(string Source, string? EditorVersion, int Projects, int BeeProjects,
    int EditorDags, int ResponseFiles, int MatchedProfiles, int MissingDlls, int MissingEngineDlls,
    int PackageDlls, int MetadataDlls, bool CoreModule, bool EditorModule, int ProfilesWithCore,
    bool MatchingEditorInstalled, string? Failure = null,int MatchingResponseFiles=0,int WithEditorDefine=0,
    int ReferenceRows=0,int AttemptedDags=0,int ProjectsWithEditorData=0,string? EditorDagKind=null,
    int GitDlls=0,int CachedPackageDlls=0)
{
    public string? Advice => Failure switch {
        "noEditorDag" => "No Editor Bee data. Import the project in Unity, wait for compilation, then select the project root.",
        "noMatchingProfiles" when MatchingResponseFiles==0 => "No Editor response files match the assembly names in Git. Check the project and revision.",
        "noMatchingProfiles" when WithEditorDefine==0 => "Matching response files lack UNITY_EDITOR. Check the Bee format and compile scripts in Unity Editor.",
        "noMatchingProfiles" => "No readable DLLs for the matched Editor profiles. Recompile in Unity or select a reference pack.",
        "invalidPack" => "Check the reference pack manifest and DLLs, or select the original imported Unity project.",
        "unreadable" => "Check that CodeAtlas can read the selected Unity folder and referenced DLLs.",
        "multipleProjects" => "Multiple projects have Editor data. Choose one imported Unity project in Edit project → Unity references folder.",
        _ when Source=="git" && EditorDags>0 => "Bee data exists but is not in use. In Edit project, check Unity references folder and select the imported Unity project.",
        _ when Source=="git" && BeeProjects>0 => "Library/Bee exists but no Editor DAG was found. Check the Unity version and wait for script compilation.",
        _ when Source=="git" => "Unity DLLs are not loaded. Select the imported Unity project with Library/Bee, a reference pack or the Unity Editor version folder.",
        _ when !CoreModule => "UnityEngine.CoreModule is missing. Recompile locally in the matching Unity Editor and select the folder containing Assets and Library.",
        _ when Source=="editor" => "Using Editor modules with settings inferred from Git. Bee or a reference pack can improve accuracy.",
        _ when MissingDlls>0 => "Some Bee DLLs are missing. Check the local Unity installation and recompile this project before reopening it.",
        _ => null
    };

    public static string? Version(string text)
    {
        var match=Regex.Match(text,@"(?m)^m_EditorVersion:[ \t]*([0-9]{1,4}\.[0-9]{1,3}\.[0-9]{1,4}[abfp][0-9]{1,3}(?:c[0-9]{1,3})?)[ \t]*\r?$",
            RegexOptions.CultureInvariant|RegexOptions.NonBacktracking);
        return match.Success ? match.Groups[1].Value : null;
    }

    public static string? Installed(string? version)
    {
        if (version==null) return null;
        var hub=OperatingSystem.IsMacOS()?"/Applications/Unity/Hub/Editor":
            OperatingSystem.IsWindows()?Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),"Unity","Hub","Editor"):null;
        return hub==null?null:Modules(Path.Combine(hub,version));
    }

    public static string? Modules(string root)
    {
        foreach (var folder in new[] { "Unity.app/Contents/Managed", "Contents/Managed", "Editor/Data/Managed", "Data/Managed", "" })
        foreach (var child in new[] { "UnityEngine","" })
        {
            var path=Path.Combine(root,folder,child);
            if (File.Exists(Path.Combine(path,"UnityEngine.CoreModule.dll"))) return path;
        }
        return null;
    }

    // Bee may append a build configuration after the E (Editor) marker.
    // Never treat player DAGs as editor imports, even when their timestamps are newer.
    public static string? EditorKind(DirectoryInfo dag)
    {
        foreach (var kind in new[] { "E", "EDbg", "ERel" })
            if (dag.Name.EndsWith(kind+".dag",StringComparison.Ordinal)) return kind;
        return null;
    }

    public static IEnumerable<FileInfo> Responses(DirectoryInfo dag) =>
        dag.EnumerateFiles("*.rsp").Where(file=>!file.Name.EndsWith(".dll.mvfrm.rsp",StringComparison.OrdinalIgnoreCase));

    public static DirectoryInfo[] Dags(string project)
    {
        var root=new DirectoryInfo(Path.Combine(project,"Library","Bee","artifacts"));
        return root.Exists ? root.EnumerateDirectories("*.dag")
            .Where(d=>EditorKind(d)!=null && Responses(d).Any())
            .OrderByDescending(d=>d.LastWriteTimeUtc).ThenBy(d=>d.Name,StringComparer.Ordinal).ToArray() : [];
    }

    public static UnityHealth Probe(Dictionary<string,string?> projects,string? selected,out string? singleProject,
        out FileInfo[] firstResponses)
    {
        firstResponses=[];
        string? version=projects.Values.Distinct().Count()==1 ? projects.Values.First() : null;
        int bee=0, dags=0, files=0;
        var imported=new List<string>();
        foreach (var path in selected==null ? projects.Keys.AsEnumerable() : [selected])
        {
            try
            {
                if (Directory.Exists(Path.Combine(path,"Library","Bee"))) bee++;
                var candidates=Dags(path);
                if (candidates.Length>0) imported.Add(path);
                foreach (var dag in candidates)
                {
                    dags++;
                    // The first DAG is the only one eligible for fast reuse.
                    // Hand the same directory snapshot to the freshness check.
                    if (dags==1)
                    {
                        firstResponses=Responses(dag).ToArray();
                        files+=firstResponses.Length;
                    }
                    else files+=Responses(dag).Count();
                }
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
        }
        singleProject=imported.Count==1 ? imported[0] : null;
        var chosen=selected??singleProject;
        if (chosen!=null && projects.TryGetValue(Path.TrimEndingDirectorySeparator(chosen),out var specific)) version=specific;
        return new("git",version,projects.Count,bee,dags,files,0,0,0,0,0,false,false,0,Installed(version)!=null,
            ProjectsWithEditorData:imported.Count);
    }
}
