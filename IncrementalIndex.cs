using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;

record IndexUpdate(string Mode, int Rebuilt, int Reused, string? BaseSha=null, int ChangedFiles=0, int ContextAssemblies=0,
    int ApiReused=0);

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
        CodeIndex previous, Action<Stage> progress, ErrorSummary diagnostics, IndexPreview? preview,bool review=false)
    {
        if (previous.DocumentsOnly || preview?.DocumentsOnly==true) return null;
        var timer = System.Diagnostics.Stopwatch.StartNew();
        var paths = preview?.BaseSha==previous.Sha ? preview.ChangedPaths! : git.ChangedPaths(previous.Sha,sha);
        if (paths.Any(Configuration)) return null;
        var changed = paths.Where(options.Accepts).ToHashSet(StringComparer.Ordinal);
        CodeIndex Unchanged(int skipped)
        {
            graph.CountFiles(previous.Files.Keys);
            return new CodeIndex(sha) {
                History=preview?.History ?? git.History(sha), Files=previous.Files, files=previous.files, Symbols=previous.Symbols,
                directory=previous.directory,
                Tree=preview?.Blobs ?? (skipped==previous.Skipped && !paths.Any(options.Accepts)?previous.Tree:null),
                LineCount=previous.LineCount, Skipped=skipped, Errors=previous.Errors,
                References=previous.References, Diagnostics=previous.Diagnostics, assemblyErrors=previous.assemblyErrors,
                implementationOrigins=previous.implementationOrigins, grams=previous.grams,
                CacheIdentity=previous.CacheIdentity,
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

        var index = new CodeIndex(sha) { History=preview?.History ?? git.History(sha), Tree=blobs, Preview=preview, Skipped=skipped };
        graph.CountFiles(files);
        // Losing the last file or gaining the first one can activate implicit edges.
        var directory=review ? previous.directory??=new GraphDirectory(previous,graph) : null;
        var owners = directory?.Owners ?? previous.Files.Keys.ToDictionary(p=>p,graph.Owner);
        var oldNames = owners.Values.OfType<string>().ToHashSet();
        if (!oldNames.SetEquals(graph.ActiveNames)) return null;
        if (graph.HasCycles) return null;
        var direct=changed.Select(graph.Owner).OfType<string>().ToHashSet(StringComparer.Ordinal);
        var all=graph.Dependents(direct);
        var affected=new HashSet<string>(direct,StringComparer.Ordinal);
        var moves=new Dictionary<string,Dictionary<(int,int),(int,int)>>(StringComparer.Ordinal);
        if (all.Count>direct.Count)
        {
            // A consumer can only be skipped when every changed file of every upstream
            // assembly it uses keeps its declaration surface. Mixed edits take the union.
            var apiChanges=new HashSet<string>(StringComparer.Ordinal);
            foreach (var path in changed)
            {
                if (graph.Owner(path) is not {} owner || apiChanges.Contains(owner)) continue;
                if (!previous.Files.TryGetValue(path,out var old) || !updated.TryGetValue(path,out var current) ||
                    !AssemblyApi.Same(path,old.Lines,current,graph,moves[path]=[],allowHelpers:previous.Errors==0))
                    apiChanges.Add(owner);
            }
            affected.UnionWith(graph.Dependents(apiChanges));
        }
        if (affected.Count==oldNames.Count) return null;
        if(directory!=null) index.overlay=new Overlay(previous);
        int avoided=all.Count-affected.Count;
        var reuse = new Reuse(previous,index,graph,owners,affected,avoided>0 ? graph.Dependencies(oldNames.Except(affected)).Intersect(affected).ToHashSet() : [],moves);
        index.Incremental = new("partial",affected.Count,oldNames.Count-affected.Count,previous.Sha,
            changed.Count,reuse.Required.Count-affected.Count,avoided);
        Console.WriteLine($"Unity · {affected.Count} assemblies affected · {index.Incremental.Reused} reused · {avoided} saved by API comparison");
        var parse=graph.PrepareReuse(previous.Unity, reuse.Required, affected);
        var trees = new List<SyntaxTree>();
        int done = 0;
        foreach (var path in files)
        {
            if (done++ % 100 == 0) progress(new(0,done-1,files.Length,index.LineCount,0,0,skipped){ Partial=true });
            string[] lines=updated.TryGetValue(path,out var rows) ? rows : previous.Files[path].Lines;
            bool share=index.overlay!=null && !changed.Contains(path) && !affected.Contains(owners.GetValueOrDefault(path)!);
            index.AddFile(share?previous.Files[path]:new SourceFile(path,lines),false);
            if (graph.Owner(path) is {} unit && parse.Contains(unit))
                trees.Add(CSharpSyntaxTree.ParseText(string.Join('\n',lines),graph.ParseOptions(path),path:path));
        }
        index.UpdateTextIndex(previous,changed);
        index.Analyze(trees,options,graph,progress,diagnostics,reuse);
        if(index.overlay==null)index.References=index.Symbols.Sum(s=>(long)s.Usages.Count);
        index.Indexed=DateTimeOffset.UtcNow;
        index.Seconds=Math.Round(timer.Elapsed.TotalSeconds,2);
        return index;
    }

    // A snapshot has dense IDs. Keep the previous graph immutable while translating
    // retained IDs into the same declaration order a fresh build would use.
    private sealed class Reuse(CodeIndex previous, CodeIndex next, UnityGraph graph,
        Dictionary<string,string?> owners, HashSet<string> rebuild, HashSet<string> boundary,
        Dictionary<string,Dictionary<(int,int),(int,int)>> moves)
    {
        public CodeIndex Previous => previous;
        public UnityGraph Graph => graph;
        public HashSet<string> Rebuild => rebuild;
        public HashSet<string> Required { get; } = graph.Dependencies(rebuild);
        private readonly int[] ids = next.overlay==null?new int[previous.Symbols.Count]:[];
        private readonly ILookup<string?,SymbolEntry>? groups = next.overlay==null?previous.Symbols.ToLookup(s=>owners[s.Declaration.File]):null;
        private bool Retained(string path) => owners.GetValueOrDefault(path) is {} name && !rebuild.Contains(name);

        public void RetainSymbols(string name)
        {
            if(next.overlay!=null)
            {
                var part=previous.directory!.Assemblies[name];
                next.overlay.Borrow(part.Start,part.Count,next.Symbols.Count);
                next.Symbols.AddRange(System.Runtime.InteropServices.CollectionsMarshal.AsSpan(previous.Symbols).Slice(part.Start,part.Count));
                return;
            }
            foreach (var symbol in groups![name])
            {
                int id=next.Symbols.Count;
                ids[symbol.Id]=id+1;
                var decl=symbol.Id==id ? symbol.Declaration : symbol.Declaration with { Id=id };
                next.Symbols.Add(new SymbolEntry(id,symbol.Name,symbol.Kind,symbol.Signature,decl));
            }
        }

        private int Map(int old) => next.overlay?.Map(old) ??
            (ids[old]>0 ? ids[old]-1 : throw new InvalidDataException("Invalid retained symbol"));
        private Hit Translate(Hit hit) =>
            hit.Id is int old && Map(old)!=old ? hit with { Id=Map(old) } : hit;

        // Reconnect unchanged callers to newly bound declarations. The syntax comparison
        // supplies exact declaration positions even when locals or entire bodies moved.
        private void Reconnect()
        {
            if (boundary.Count==0) return;
            var declarations=new Dictionary<(string,int,int),SymbolEntry>();
            foreach (var entry in next.Symbols)
            {
                var d=entry.Declaration;
                if (owners.GetValueOrDefault(d.File) is {} owner && boundary.Contains(owner))
                    declarations.Add((d.File,d.Line,d.Column),entry);
            }
            foreach (string name in boundary)
            foreach (var old in OldAssembly(name))
            {
                var d=old.Declaration;
                var position=(d.Line,d.Column);
                if (moves.TryGetValue(d.File,out var changed) && !changed.TryGetValue(position,out position)) continue;
                if (!declarations.TryGetValue((d.File,position.Line,position.Column),out var entry) ||
                    old.Name!=entry.Name || old.Kind!=entry.Kind || old.Signature!=entry.Signature) continue;
                if(next.overlay!=null)next.overlay.Links.Add(old.Id,entry.Id);
                else ids[old.Id]=entry.Id+1;
            }
        }

        private IEnumerable<SymbolEntry> OldAssembly(string name)
        {
            if(groups!=null)return groups[name];
            var part=previous.directory!.Assemblies[name];
            return previous.Symbols.GetRange(part.Start,part.Count);
        }

        // Detach a retained target before any writes by Roslyn. Removing old edges
        // depends on where the reference was written, not on the target's owner.
        private SymbolEntry Writable(int id)
        {
            var entry=next.Symbols[id];
            if(next.overlay==null || !next.overlay.Shared(entry))return entry;
            var clone=entry with {Id=id,Declaration=Translate(entry.Declaration),
                Usages=[],Calls=entry.Calls.Select(Translate).ToList(),Implementations=[]};
            CopyIncoming(entry,clone);
            return next.Symbols[id]=clone;
        }
        private void CopyIncoming(SymbolEntry old,SymbolEntry target)
        {
            foreach(var hit in old.Usages)
                if(Retained(hit.File))target.Usages.Add(Translate(hit));
            for(int j=0;j<old.Implementations.Count;j++)
            {
                var hit=old.Implementations[j];
                var origin=previous.implementationOrigins.GetValueOrDefault((old.Id,j),hit.File);
                if(Retained(origin))target.Implementations.Add(next.Implementation(hit));
            }
        }

        private void RestoreOverlay()
        {
            var parts=previous.directory!.Assemblies;
            next.References=previous.References;
            foreach(string name in rebuild)
            {
                var part=parts[name];
                next.References-=part.References;
                foreach(int old in part.ExternalTargets)
                    if(Retained(previous.Symbols[old].Declaration.File))Writable(Map(old));
            }
            foreach(var (old,id) in next.overlay!.Links)
                CopyIncoming(previous.Symbols[old],next.Symbols[id]);
        }

        public void RestoreEdges()
        {
            Reconnect();
            if(next.overlay!=null)
            {
                RestoreOverlay();
                return;
            }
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
                bool retained=Retained(symbol.Declaration.File);
                if (!retained && !boundary.Contains(owners[symbol.Declaration.File]!)) continue;
                // Unmapped body-local declarations are intentionally dropped. Any retained
                // edge to one must invalidate reuse rather than silently break navigation.
                SymbolEntry Target() => next.Symbols[Map(symbol.Id)];
                foreach (var hit in symbol.Usages)
                    if (Retained(hit.File)) Target().Usages.Add(Translate(hit));
                if (retained) foreach (var hit in symbol.Calls) Target().Calls.Add(Translate(hit));
                for (int j=0;j<symbol.Implementations.Count;j++)
                {
                    var hit=symbol.Implementations[j];
                    string origin=previous.implementationOrigins.GetValueOrDefault((symbol.Id,j),hit.File);
                    if (!Retained(origin)) continue;
                    var target=Target();
                    if (origin!=hit.File) next.implementationOrigins[(target.Id,target.Implementations.Count)]=origin;
                    target.Implementations.Add(next.Symbols[Map(hit.Id!.Value)].Declaration);
                }
                if (ids[symbol.Id]!=0) next.References+=Target().Usages.Count;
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
                var mapped=next.overlay==null?id:Map(id);
                if (next.Symbols[mapped].Kind==Kind(symbol)) return Writable(mapped);
            }
            return null;
        }
    }
}
