using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;

record IndexUpdate(string Mode, int Rebuilt, int Reused, string? BaseSha=null, int ChangedFiles=0, int ContextAssemblies=0,
    int ApiReused=0, int ReusedFilesInAssembly=0);

sealed partial class CodeIndex
{
    public IndexUpdate? Incremental { get; set; }
    public string? Profile { get; set; }

    // Configuration changes require checking the effective compiler inputs and file owners.
    private static readonly string[] ConfigExtensions = [".asmdef",".asmref",".asmdef.meta",".asmref.meta",".dll",".dll.meta",
        ".rsp","/packages-lock.json","/manifest.json","/package.json"];

    internal static bool Configuration(string path) =>
        ConfigExtensions.Any(ext=>path.EndsWith(ext,StringComparison.OrdinalIgnoreCase)) ||
        ("/"+path).Contains("/ProjectSettings/",StringComparison.OrdinalIgnoreCase) ||
        path is "manifest.json" or "packages-lock.json" or "package.json";

    public static CodeIndex? Update(GitSource git, string sha, Options options, UnityGraph graph,
        CodeIndex previous, Action<Stage> progress, ErrorSummary diagnostics, IndexPreview? preview,bool review,
        Action<string> fallback, Dictionary<string,string[]?>? staged)
    {
        CodeIndex? Full(string reason) { fallback(reason); return null; }
        if (previous.DocumentsOnly || preview?.DocumentsOnly==true) return Full("documentsOnly");
        var timer = System.Diagnostics.Stopwatch.StartNew();
        var paths = preview?.BaseSha==previous.Sha ? preview.ChangedPaths! : git.ChangedPaths(previous.Sha,sha);
        bool configChanged=paths.Any(Configuration);
        // A live review has the actual base graph, including ownership and
        // compiler options. A disk-only branch predecessor may not have it.
        var basis=review ? previous.Unity : null;
        if (configChanged && basis==null) return Full("configurationChanged");
        var changed = paths.Where(options.Accepts).ToHashSet(StringComparer.Ordinal);
        CodeIndex Unchanged(int skipped,bool counted=false)
        {
            if(!counted) graph.CountFiles(previous.files);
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
        if (changed.Count==0 && !configChanged) return Unchanged(previous.Skipped);

        var blobs = preview?.Blobs ?? git.Blobs(sha,options.Accepts);
        var updated = new Dictionary<string,string[]>();
        var edits = new Dictionary<string,string>();
        foreach (var path in changed)
            if (blobs.TryGetValue(path,out var oid)) edits.Add(path,oid);
        foreach (var (path,code) in git.ReadBlobs(edits,options.MaxKiB))
        {
            var lines=code?.Split('\n');
            if(staged!=null) staged[path]=lines;
            if(lines!=null) updated.Add(path,lines);
        }

        // A blob unchanged under the same profile is indexed exactly when it was in the previous snapshot.
        var files=new List<(string Path,string[] Lines)>(blobs.Count);
        foreach (var path in blobs.Keys)
        {
            var lines=changed.Contains(path) ? updated.GetValueOrDefault(path) : previous.Files.GetValueOrDefault(path)?.Lines;
            if (lines!=null) files.Add((path,lines));
        }
        if (files.Count==0) return Full("noSources");
        int skipped = blobs.Count-files.Count;
        changed.RemoveWhere(path=>!updated.ContainsKey(path) && !previous.Files.ContainsKey(path));
        if (changed.Count==0 && !configChanged) return Unchanged(skipped);

        var index = new CodeIndex(sha) { History=preview?.History ?? git.History(sha), Tree=blobs, Preview=preview, Skipped=skipped };
        graph.CountFiles(files);
        if (graph.HasCycles || basis?.HasCycles==true) return Full("graphCycle");
        var directory=review ? previous.directory??=new GraphDirectory(previous,basis??graph) : null;
        var owners = directory?.Owners ?? previous.Files.Keys.ToDictionary(p=>p,graph.Owner);
        var oldNames = owners.Values.OfType<string>().ToHashSet();
        var active=graph.ActiveNames.ToHashSet(StringComparer.Ordinal);
        if (active.Count==0) return Full("noSources");
        var structural=new HashSet<string>(StringComparer.Ordinal);
        if (configChanged || !oldNames.SetEquals(active))
        {
            if (basis==null) return Full("assemblySetChanged");
            structural=graph.ChangedCompilations(basis);
            // An asmref or a new folder boundary can transfer unchanged source
            // to another unit. Rebind both ends, including newly text-only files.
            foreach (var (path,old) in owners)
            {
                var owner=graph.Owner(path);
                if (owner==old) continue;
                if (old!=null) structural.Add(old);
                if (owner!=null) structural.Add(owner);
            }
            if (changed.Count==0 && structural.Count==0) return Unchanged(skipped,true);
        }
        var direct=changed.Select(graph.Owner).OfType<string>().ToHashSet(StringComparer.Ordinal);
        direct.UnionWith(structural);
        var all=graph.Dependents(direct);
        var affected=new HashSet<string>(direct,StringComparer.Ordinal);
        var moves=new Dictionary<string,Dictionary<(int,int),(int,int)>>(StringComparer.Ordinal);
        var editsOnly = !configChanged && structural.Count==0
            ? MethodEdits.TryCreate(graph, previous, owners, changed, direct, updated, moves)
            : null;
        int? apiRoots=null;
        if (editsOnly==null && all.Count>direct.Count)
        {
            // A consumer can only be skipped when every changed file of every upstream
            // assembly it uses keeps its declaration surface. Mixed edits take the union.
            var apiChanges=new HashSet<string>(structural,StringComparer.Ordinal);
            foreach (var path in changed)
            {
                if (graph.Owner(path) is not {} owner || apiChanges.Contains(owner)) continue;
                if (!previous.Files.TryGetValue(path,out var old) || !updated.TryGetValue(path,out var current) ||
                    !AssemblyApi.Same(path,old.Lines,current,graph,moves[path]=[],allowHelpers:previous.Errors==0))
                    apiChanges.Add(owner);
            }
            apiRoots=apiChanges.Count;
            affected.UnionWith(graph.Dependents(apiChanges));
        }
        // Keep retired units in the invalidation set to remove old incoming
        // references, but never try to compile or count them in this revision.
        int rebuilt=affected.Count(active.Contains);
        if (editsOnly==null && rebuilt==active.Count) return Full("allAssembliesAffected");
        if(directory!=null) index.overlay=new Overlay(previous);
        int avoided=all.Count-affected.Count;
        var boundary = editsOnly!=null ? direct : avoided>0 ? graph.Dependencies(active.Except(affected)).Intersect(affected).ToHashSet() : [];
        var reuse = new Reuse(previous,index,graph,owners,affected,boundary,moves,editsOnly);
        index.Incremental = new("partial",rebuilt,active.Count-rebuilt,previous.Sha,
            changed.Count,reuse.Required.Count-rebuilt,avoided,editsOnly?.ReusedFiles ?? 0);
        Console.WriteLine($"Unity · {affected.Count} assemblies affected · {index.Incremental.Reused} reused · {avoided} saved by API comparison");
        var trees = new List<SyntaxTree>();
        int parsed=0,syntaxReused=0;
        using (AgentMetrics.Measure(AgentMetrics.Stage.Preparation))
        {
            var parse=graph.PrepareReuse(previous.Unity, reuse.Required, affected,editsOnly?.Trees);
            var unchanged=graph.UnchangedTrees(parse,changed);
            int done = 0;
            foreach (var (path,lines) in files)
            {
                if (done++ % 100 == 0) progress(new(0,done-1,files.Count,index.LineCount,0,0,skipped){ Partial=true });
                var owner=graph.Owner(path);
                // Bind counts semantic work. Also count edited text-only files.
                if (owner==null && changed.Contains(path)) index.reindexed++;
                bool share=index.overlay!=null && !changed.Contains(path) && (editsOnly!=null ||
                    (!affected.Contains(owners.GetValueOrDefault(path)!) && !affected.Contains(owner!)));
                index.AddFile(share?previous.Files[path]:new SourceFile(path,lines),false);
                if (owner is not {} unit || !parse.Contains(unit)) continue;
                if (editsOnly?.Trees.GetValueOrDefault(path) is {} edit) trees.Add(edit);
                else if (unchanged.TryGetValue(path,out var tree))
                {
                    trees.Add(tree);
                    syntaxReused++;
                }
                else
                {
                    trees.Add(CSharpSyntaxTree.ParseText(string.Join('\n',lines),graph.ParseOptions(path),path:path));
                    parsed++;
                }
            }
        }
        index.UpdateTextIndex(previous,changed);
        index.Analyze(trees,options,graph,progress,diagnostics,reuse);
        AgentMetrics.Frontier(direct.Count,structural.Count,apiRoots,affected.Count-direct.Count,avoided,
            files.Count,parsed,syntaxReused);
        if(index.overlay==null)index.References=index.Symbols.Sum(s=>(long)s.Usages.Count);
        index.Indexed=DateTimeOffset.UtcNow;
        index.Seconds=Math.Round(timer.Elapsed.TotalSeconds,2);
        return index;
    }

    // A snapshot has dense IDs. Keep the previous graph immutable while translating
    // retained IDs into the same declaration order a fresh build would use.
    private sealed partial class Reuse(CodeIndex previous, CodeIndex next, UnityGraph graph,
        Dictionary<string,string?> owners, HashSet<string> rebuild, HashSet<string> boundary,
        Dictionary<string,Dictionary<(int,int),(int,int)>> moves, MethodEdits? edits)
    {
        public CodeIndex Previous => previous;
        public MethodEdits? Edits { get; } = edits;
        public UnityGraph Graph => graph;
        public HashSet<string> Rebuild => rebuild;
        public HashSet<string> Required { get; } = graph.Dependencies(graph.AssemblyOrder.Where(rebuild.Contains));
        private readonly int[] ids = next.overlay==null?new int[previous.Symbols.Count]:[];
        private readonly ILookup<string?,SymbolEntry>? groups = next.overlay==null?previous.Symbols.ToLookup(s=>owners[s.Declaration.File]):null;
        private bool Retained(string path) => owners.GetValueOrDefault(path) is {} name &&
            (Edits!=null ? !Edits.Trees.ContainsKey(path) : !rebuild.Contains(name));

        public void RetainSymbols(string name)
        {
            if(next.overlay!=null)
            {
                var part=previous.directory!.Assemblies[name];
                RetainRange(part.Start,part.Count);
                return;
            }
            foreach (var symbol in groups![name]) RetainSymbol(symbol);
        }

        private void RetainSymbol(SymbolEntry symbol)
        {
            int id=next.Symbols.Count;
            ids[symbol.Id]=id+1;
            var decl=symbol.Id==id ? symbol.Declaration : symbol.Declaration with { Id=id };
            next.Symbols.Add(new SymbolEntry(id,symbol.Name,symbol.Kind,symbol.Signature,decl));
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
            var current = Edits==null ? next.Symbols : EditedSymbols(next);
            foreach (var entry in current)
            {
                var d=entry.Declaration;
                if (owners.GetValueOrDefault(d.File) is {} owner && boundary.Contains(owner))
                    declarations.Add((d.File,d.Line,d.Column),entry);
            }
            var originals = Edits==null ? boundary.SelectMany(OldAssembly) : EditedSymbols(previous);
            foreach (var old in originals)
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

        // Detach a retained target before merging any new edges into it.
        // The origin of a reference determines whether the old edge survives.
        public SymbolEntry Writable(int id)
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
                if (!Retained(origin)) continue;
                if (origin!=hit.File) next.implementationOrigins[(target.Id,target.Implementations.Count)]=origin;
                target.Implementations.Add(next.Implementation(hit));
            }
        }

        private void RestoreOverlay()
        {
            var parts=previous.directory!.Assemblies;
            next.References=previous.References;
            if (Edits!=null) RemoveFileEdges(parts);
            else foreach(string name in rebuild)
            {
                if (!parts.TryGetValue(name,out var part)) continue; // newly introduced assembly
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
                file.Hints=source.Hints;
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
        public int? LookupId(ISymbol symbol)
        {
            if (symbol.Locations.FirstOrDefault() is not { SourceTree: {} tree } loc || !Retained(tree.FilePath))
                return null;
            var pos=loc.GetLineSpan().StartLinePosition;
            foreach (var piece in next.Files[tree.FilePath].Tokens[pos.Line] ?? [])
            {
                if (!piece.Declaration || piece.Start!=pos.Character || piece.Id is not int id) continue;
                var mapped=next.overlay==null?id:Map(id);
                if (next.Symbols[mapped].Kind==Kind(symbol)) return mapped;
            }
            return null;
        }
    }
}
