using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;

record IndexUpdate(string Mode, int Rebuilt, int Reused, string? BaseSha=null, int ChangedFiles=0, int ContextAssemblies=0);

sealed partial class CodeIndex
{
    public IndexUpdate? Incremental { get; set; }
    public string? Profile { get; set; }

    // Compare immutable trees, including both paths of renames. A changed compilation
    // environment can affect every unit, so it always takes the full path.
    private static readonly string[] ConfigExtensions = [".asmdef",".asmref",".asmdef.meta",".asmref.meta",".dll",".dll.meta",
        ".rsp","/packages-lock.json","/manifest.json","/package.json"];

    private static bool Configuration(string path) =>
        ConfigExtensions.Any(ext=>path.EndsWith(ext,StringComparison.OrdinalIgnoreCase)) ||
        ("/"+path).Contains("/ProjectSettings/",StringComparison.OrdinalIgnoreCase) ||
        path is "manifest.json" or "packages-lock.json" or "package.json";

    public static CodeIndex? Update(GitSource git, string sha, Options options, UnityGraph graph,
        CodeIndex previous, Action<Stage> progress, ErrorSummary diagnostics, IndexPreview? preview)
    {
        var timer = System.Diagnostics.Stopwatch.StartNew();
        var paths = git.ChangedPaths(previous.Sha,sha);
        if (paths.Any(Configuration)) return null;
        var changed = paths.Where(options.Accepts).ToHashSet(StringComparer.Ordinal);
        CodeIndex Unchanged(int skipped)
        {
            graph.CountFiles(previous.Files.Keys);
            return new CodeIndex(sha) {
                History=preview?.History ?? git.History(sha), Files=previous.Files, files=previous.files, Symbols=previous.Symbols,
                LineCount=previous.LineCount, Skipped=skipped, Errors=previous.Errors,
                References=previous.References, Diagnostics=previous.Diagnostics, assemblyErrors=previous.assemblyErrors,
                implementationOrigins=previous.implementationOrigins, grams=previous.grams,
                Indexed=DateTimeOffset.UtcNow, Seconds=Math.Round(timer.Elapsed.TotalSeconds,2),
                Incremental=new("unchanged",0,graph.ActiveNames.Length,previous.Sha)
            };
        }
        if (changed.Count==0) return Unchanged(previous.Skipped);

        var blobs = preview?.Blobs ?? git.Blobs(sha,options.Accepts);
        var updated = new Dictionary<string,string[]>();
        var edits = new Dictionary<string,string>();
        foreach (var path in changed)
            if (blobs.TryGetValue(path,out var oid)) edits.Add(path,oid);
        foreach (var (path,code) in git.ReadBlobs(edits,options.MaxKiB))
            if (code!=null) updated.Add(path,code.Split('\n'));

        // A blob unchanged under the same profile is indexed exactly when it was in the previous snapshot.
        var files = blobs.Keys.Where(path=>changed.Contains(path) ? updated.ContainsKey(path) : previous.Files.ContainsKey(path)).ToArray();
        if (files.Length==0) return null;
        int skipped = blobs.Count-files.Length;
        changed.RemoveWhere(path=>!updated.ContainsKey(path) && !previous.Files.ContainsKey(path));
        if (changed.Count==0) return Unchanged(skipped);

        var index = new CodeIndex(sha) { History=preview?.History ?? git.History(sha), Preview=preview, Skipped=skipped };
        graph.CountFiles(files);
        // Losing the last file or gaining the first one can activate implicit edges.
        var owners = previous.Files.Keys.ToDictionary(p=>p,graph.Owner);
        var oldNames = owners.Values.OfType<string>().ToHashSet();
        if (!oldNames.SetEquals(graph.ActiveNames)) return null;
        var affected = graph.Dependents(changed.Select(graph.Owner).OfType<string>());
        affected.IntersectWith(oldNames);
        if (affected.Count==oldNames.Count || graph.HasCycles) return null;
        var reuse = new Reuse(previous,index,graph,owners,affected);
        index.Incremental = new("partial",affected.Count,oldNames.Count-affected.Count,previous.Sha,
            changed.Count,reuse.Required.Count-affected.Count);
        Console.WriteLine($"Unity · {affected.Count} assemblies affected · {index.Incremental.Reused} reused");
        var trees = new List<SyntaxTree>();
        int done = 0;
        foreach (var path in files)
        {
            if (done++ % 100 == 0) progress(new(0,done-1,files.Length,index.LineCount,0,0,skipped));
            string[] lines=updated.TryGetValue(path,out var rows) ? rows : previous.Files[path].Lines;
            index.AddFile(new SourceFile(path,lines),false);
            if (graph.Owner(path) is {} unit && reuse.Required.Contains(unit))
                trees.Add(CSharpSyntaxTree.ParseText(string.Join('\n',lines),graph.ParseOptions(path),path:path));
        }
        index.UpdateTextIndex(previous,changed);
        index.Analyze(trees,options,graph,progress,diagnostics,reuse);
        index.References=index.Symbols.Sum(s=>(long)s.Usages.Count);
        index.Indexed=DateTimeOffset.UtcNow;
        index.Seconds=Math.Round(timer.Elapsed.TotalSeconds,2);
        return index;
    }

    // A snapshot has dense IDs. Keep the previous graph immutable while translating
    // retained IDs into the same declaration order a fresh build would use.
    private sealed class Reuse(CodeIndex previous, CodeIndex next, UnityGraph graph,
        Dictionary<string,string?> owners, HashSet<string> rebuild)
    {
        public CodeIndex Previous => previous;
        public UnityGraph Graph => graph;
        public HashSet<string> Rebuild => rebuild;
        public HashSet<string> Required { get; } = graph.Dependencies(rebuild);
        private readonly int[] ids = new int[previous.Symbols.Count];
        private readonly ILookup<string?,SymbolEntry> groups = previous.Symbols.ToLookup(s=>owners[s.Declaration.File]);
        private bool Retained(string path) => owners.GetValueOrDefault(path) is {} name && !rebuild.Contains(name);

        public void RetainSymbols(string name)
        {
            foreach (var symbol in groups[name])
            {
                int id=next.Symbols.Count;
                ids[symbol.Id]=id+1;
                var decl=symbol.Id==id ? symbol.Declaration : symbol.Declaration with { Id=id };
                next.Symbols.Add(new SymbolEntry(id,symbol.Name,symbol.Kind,symbol.Signature,decl));
            }
        }

        private int Map(int old) => ids[old]>0 ? ids[old]-1 : throw new InvalidDataException("Invalid retained symbol");
        private Hit Translate(Hit hit) =>
            hit.Id is int old && Map(old)!=old ? hit with { Id=Map(old) } : hit;

        public void RestoreEdges()
        {
            foreach (var source in previous.files)
            {
                if (!Retained(source.Path)) continue;
                var file=next.Files[source.Path];
                foreach (int member in source.Members) file.Members.Add(Map(member));
                for (int i=0;i<source.Tokens.Length;i++)
                {
                    var row=source.Tokens[i];
                    if (row==null) continue;
                    var result=row;
                    for (int j=0;j<row.Length;j++)
                    {
                        if (row[j].Id is not int old || Map(old)==old) continue;
                        if (result==row) result=(Piece[])row.Clone();
                        result[j]=row[j] with { Id=Map(old) };
                    }
                    file.Tokens[i]=result;
                }
                next.Preview?.Complete(file);
            }
            foreach (var symbol in previous.Symbols)
            {
                if (ids[symbol.Id]==0) continue;
                var target=next.Symbols[Map(symbol.Id)];
                foreach (var hit in symbol.Usages)
                    if (Retained(hit.File)) target.Usages.Add(Translate(hit));
                foreach (var hit in symbol.Calls) target.Calls.Add(Translate(hit));
                for (int j=0;j<symbol.Implementations.Count;j++)
                {
                    var hit=symbol.Implementations[j];
                    string origin=previous.implementationOrigins.GetValueOrDefault((symbol.Id,j),hit.File);
                    if (!Retained(origin)) continue;
                    if (origin!=hit.File) next.implementationOrigins[(target.Id,target.Implementations.Count)]=origin;
                    target.Implementations.Add(Translate(hit));
                }
                next.References+=target.Usages.Count;
            }
        }

        // Referenced, unchanged source units participate in compilation but skip both
        // semantic passes. Resolve their symbols via the retained declaration coordinates.
        public SymbolEntry? Lookup(ISymbol symbol)
        {
            if (symbol.Locations.FirstOrDefault() is not { SourceTree: {} tree } loc || !Retained(tree.FilePath))
                return null;
            var pos=loc.GetLineSpan().StartLinePosition;
            foreach (var piece in next.Files[tree.FilePath].Tokens[pos.Line] ?? [])
            {
                if (!piece.Declaration || piece.Start!=pos.Character || piece.Id is not int id) continue;
                var entry=next.Symbols[id];
                if (entry.Kind==Kind(symbol)) return entry;
            }
            return null;
        }
    }
}
