using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Text;
using System.Text.Json.Serialization;

record Hit(string File, int Line, int Column, string Text, string Label, string Kind, int? Id, int Length);
readonly record struct Piece(int Start, int Length, string Style, int? Id, bool Declaration,
    [property:JsonIgnore(Condition=JsonIgnoreCondition.WhenWritingDefault)] int Hint=0);
sealed class SourceFile(string path, string[] lines)
{
    public string Path => path;
    public string[] Lines => lines;
    public Piece[][] Tokens { get; } = new Piece[lines.Length][];
    public TypeHint[] Hints { get; set; } = [];
    public List<int> Members { get; } = [];
}
record SymbolEntry(int Id, string Name, string Kind, string Signature, Hit Declaration)
{
    public List<Hit> Usages { get; init; } = [];
    public List<Hit> Implementations { get; init; } = [];
    public List<Hit> Calls { get; init; } = [];
}

sealed partial class CodeIndex(string sha)
{
    public string Sha => sha;
    public string? CacheIdentity { get; set; }
    public UnityGraph? Unity { get; set; }
    public Dictionary<string,string>? Tree { get; set; }
    public IndexPreview? Preview { private get; set; }
    public Dictionary<string,SourceFile> Files { get; private init; } = [];
    // Per build only. A restored snapshot starts with zero work, and a
    // second request for the live graph must not replay its original build.
    private int reindexed;
    public object FileWork(string cache)
    {
        int reindexedFiles=cache is "memory" or "clean" or "pinned" ? 0 : reindexed;
        return new { cache,reindexedFiles,reusedFiles=Files.Count-reindexedFiles,Skipped };
    }
    public bool DocumentsOnly => files.Count==0 || !files[0].Path.EndsWith(".cs",StringComparison.OrdinalIgnoreCase);
    public List<SymbolEntry> Symbols { get; private init; } = [];
    public Revision[] History { get; private set; } = [];
    public DateTimeOffset Indexed { get; private set; }
    public int LineCount { get; private set; }
    public int Skipped { get; private set; }
    public int Errors { get; private set; }
    public ErrorGroup[] Diagnostics { get; private set; } = [];
    public double Seconds { get; private set; }
    public long References { get; private set; }
    private List<SourceFile> files { get; init; } = [];
    private Dictionary<string,ErrorGroup[]> assemblyErrors { get; init; } = [];
    public int AssembliesWithErrors => assemblyErrors.Count;
    public IEnumerable<(string Profile,ErrorGroup[] Groups)> ErrorsByProfile() =>
        assemblyErrors.Select(pair=>(Unity?.ProfileKind(pair.Key)??"default",pair.Value));
    // An interface implementation can be inherited from a method in a different assembly.
    private Dictionary<(int Symbol,int Edge),string> implementationOrigins { get; init; } = [];
    // Trigram postings point to files, not individual lines. Recheck candidates for exact matches.
    private Dictionary<long,List<int>> grams { get; init; } = [];
    private static long Key(string s, int i) => ((long)char.ToUpperInvariant(s[i]) << 32)
        | ((long)char.ToUpperInvariant(s[i+1]) << 16) | char.ToUpperInvariant(s[i+2]);

    private void AddFile(SourceFile file, bool addText = true)
    {
        int id = files.Count;
        files.Add(file);
        Files.Add(file.Path, file);
        LineCount += file.Lines.Length;
        if (addText)IndexText(file,id);
    }

    private void IndexText(SourceFile file,int id)
    {
        foreach (var row in file.Lines)
        for (int j=0; j+2<row.Length; j++)
        {
            long key = Key(row,j);
            if (!grams.TryGetValue(key,out var ids)) grams[key] = ids = [];
            if (ids.Count == 0 || ids[^1] != id) ids.Add(id);
        }
    }

    public static CodeIndex Build(GitSource git, string sha, Options options, UnityGraph? unity, Action<Stage> progress,
        ErrorSummary diagnostics, IndexPreview? preview, CodeIndex? basis, Dictionary<string,string[]?>? staged)
    {
        var time = System.Diagnostics.Stopwatch.StartNew();
        var index = new CodeIndex(sha) { History = preview?.History ?? git.History(sha), Preview=preview };
        var trees = new List<SyntaxTree>();
        var parse = new CSharpParseOptions(preprocessorSymbols:options.Defines);
        int total = 0, read = 0;
        var blobs=preview?.Blobs ?? git.IndexBlobs(sha,options);
        index.Tree=blobs;
        bool documentsOnly=blobs.Count==0 || !options.Accepts(blobs.Keys.First());
        total=blobs.Count;
        // A full Roslyn rebuild can still share immutable source text. Never
        // carry over tokens or symbol IDs. Null records a skipped blob.
        var pending=blobs;
        if(!documentsOnly && basis is {DocumentsOnly:false,Tree:{} prior} && staged!=null)
        {
            pending=new(StringComparer.Ordinal);
            foreach(var (path,oid) in blobs)
            {
                if(prior.GetValueOrDefault(path)==oid) staged[path]=basis.Files.GetValueOrDefault(path)?.Lines;
                else if(!staged.ContainsKey(path)) pending.Add(path,oid);
            }
        }
        else staged=null;
        using var reader=git.ReadBlobs(pending,options.MaxKiB,strictText:documentsOnly,skips:index.SkipReasons).GetEnumerator();
        foreach (var file in blobs.Keys)
        {
            if (read % 25 == 0) progress(new(0,read,total,index.LineCount,0,0,index.Skipped));
            read++;
            string? code=null;
            if(staged==null || !staged.TryGetValue(file,out var lines))
            {
                if(!reader.MoveNext() || reader.Current.Path!=file) throw new InvalidDataException("Missing source blob");
                code=reader.Current.Code;
                lines=code?.Split('\n');
            }
            if (lines == null) { index.Skipped++; continue; }
            index.AddFile(new SourceFile(file,lines));
            if (documentsOnly) continue;
            var settings = unity == null ? parse : unity.ParseOptions(file);
            if (!options.TextOnly && settings != null) trees.Add(CSharpSyntaxTree.ParseText(code??string.Join('\n',lines), settings, path:file));
        }
        if(reader.MoveNext()) throw new InvalidDataException("Unexpected source blob");
        if (!documentsOnly && index.Files.Count == 0)
            throw new InvalidOperationException($"Could not read any of the {index.Skipped} C# files in {sha[..7]}. Check file sizes and --max-kib ({options.MaxKiB} KiB).");
        if (!documentsOnly && !options.TextOnly)
        {
            progress(new(1,0,trees.Count,index.LineCount,0,0,index.Skipped));
            unity?.CountFiles(index.files);
            // Local edits may remove the last Unity source, leaving only out-of-scope
            // C# scripts. Keep their text and let changed-symbols report the deletion.
            if (trees.Count == 0 && git.Worktree == null)
                throw new InvalidDataException("No Unity sources found under Assets, .asmdef or .asmref");
            if (trees.Count != 0)
            {
                unity?.PrepareFullIndex();
                index.Analyze(trees,options,unity,progress,diagnostics);
            }
        }
        index.reindexed = index.Files.Count;
        index.Indexed = DateTimeOffset.UtcNow;
        index.Seconds = Math.Round(time.Elapsed.TotalSeconds,2);
        index.References = index.Symbols.Sum(s => (long)s.Usages.Count);
        return index;
    }

    private void Analyze(List<SyntaxTree> trees, Options options, UnityGraph? unity, Action<Stage> progress,
        ErrorSummary diagnostics, Reuse? reuse = null)
    {
        using var analysis=AgentMetrics.Measure(AgentMetrics.Stage.Analysis);
        var standard = ((string)AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES")!)
            .Split(Path.PathSeparator).Where(p => Path.GetDirectoryName(p) == Path.GetDirectoryName(typeof(object).Assembly.Location));
        var settings = new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary,
            nullableContextOptions:NullableContextOptions.Enable,allowUnsafe:true,concurrentBuild:false);
        var compilations = unity?.Compile(trees,standard,options,settings,reuse?.Required) ??
            [CSharpCompilation.Create("CodeAtlasSnapshot",trees,
                standard.Concat(options.Libraries).Distinct().Select(p=>MetadataReference.CreateFromFile(p)),settings)];
        var active = compilations.Where(c=>reuse==null || reuse.Rebuild.Contains(c.AssemblyName!)).ToArray();
        Bind(active,reuse?.Edits?.Trees.Count ?? active.Sum(c=>c.SyntaxTrees.Length),progress,diagnostics,reuse,unity,options.IndexWorkers);
        Diagnostics = diagnostics.Snapshot();
    }

    private static string Kind(ISymbol? s) => s switch
    {
        INamedTypeSymbol t => t.TypeKind.ToString(),
        IMethodSymbol { MethodKind: MethodKind.Constructor } => "Constructor",
        _ => s?.Kind.ToString() ?? ""
    };

    private void Bind(CSharpCompilation[] compilations, int total, Action<Stage> progress, ErrorSummary diagnostics, Reuse? reuse, UnityGraph? unity, int workers)
    {
        // Both passes visit the same files. Their shared total excludes
        // context-only trees and includes any unchanged callers we rebind.
        if (reuse!=null) reindexed+=total;
        var bySymbol = new Dictionary<ISymbol,SymbolEntry>(SymbolEqualityComparer.Default);
        var declarations = new Dictionary<(SyntaxTree,int),ISymbol>();
        Hit At(Location location, string label, string kind, int? id)
        {
            var pos = location.GetLineSpan();
            int line = pos.StartLinePosition.Line;
            return new(pos.Path, line+1, pos.StartLinePosition.Character+1, Files[pos.Path].Lines[line],
                label, kind, id, location.SourceSpan.Length);
        }
        // Bind declarations across the entire project before recording any edges.
        int done = 0;
        var active = reuse==null ? null : compilations.ToDictionary(c=>c.AssemblyName!);
        var depths = reuse==null && workers>1 && compilations.Length>1 ? unity?.CompilationDepths() : null;
        void Visit(Action<CSharpCompilation,AssemblyLane?> bind,Action<string> retain)
        {
            if (reuse==null)
            {
                VisitAssemblies(compilations,workers,depths,bind);
                return;
            }
            foreach (var name in reuse.Graph.AssemblyOrder)
                if (active!.TryGetValue(name,out var compilation)) bind(compilation,null);
                else retain(name);
        }
        var selected = reuse?.Edits?.SelectTrees(compilations);
        Visit(Declare,name=>reuse!.RetainSymbols(name));
        reuse?.RestoreEdges();
        void Declare(CSharpCompilation compilation,AssemblyLane? lane)
        {
            var splice = reuse?.StartAssembly(compilation.AssemblyName!);
            OrderedTrees(selected?[compilation.AssemblyName!] ?? compilation.SyntaxTrees, workers, lane, (tree, _) =>
            {
                var found = new List<(ISymbol,Location,string)>();
                var model = compilation.GetSemanticModel(tree);
                foreach (var node in tree.GetRoot().DescendantNodes())
                {
                    if (node is not (BaseTypeDeclarationSyntax or BaseMethodDeclarationSyntax or PropertyDeclarationSyntax
                        or VariableDeclaratorSyntax or ParameterSyntax or LocalFunctionStatementSyntax)) continue;
                    var s = model.GetDeclaredSymbol(node);
                    if (s?.Locations.FirstOrDefault(l => l.SourceTree == tree && node.Span.Contains(l.SourceSpan)) is not {} loc) continue;
                    found.Add((s,loc,s.ToDisplayString(SymbolDisplayFormat.MinimallyQualifiedFormat)));
                }
                return found;
            }, (tree, found) =>
            {
                splice?.BeforeFile(tree.FilePath);
                if (done++ % 25 == 0) progress(new(1,done-1,total,LineCount,Symbols.Count,Errors,Skipped));
                foreach (var (s,loc,signature) in found)
                {
                    declarations[(tree,loc.SourceSpan.Start)] = s;
                    if (bySymbol.ContainsKey(s)) continue;
                    int id = Symbols.Count;
                    string kind = Kind(s);
                    string name = kind == "Constructor" ? s.ContainingType.Name : s.Name;
                    var entry = new SymbolEntry(id,name,kind,signature,At(loc,signature,kind,id));
                    Symbols.Add(entry);
                    if (kind is not ("Parameter" or "Local")) Files[tree.FilePath].Members.Add(id);
                    bySymbol[s] = entry;
                }
            });
            splice?.Finish();
        }
        void AddImplementation(SymbolEntry target, Hit declaration, string origin)
        {
            reuse?.NoteImplementation(target);
            if (declaration.File != origin)
                implementationOrigins[(target.Id,target.Implementations.Count)] = origin;
            target.Implementations.Add(declaration);
        }
        foreach (var pair in bySymbol)
        {
            if (pair.Key is not INamedTypeSymbol type) continue;
            if (type.BaseType != null && ImplementationTarget(type.BaseType) is {} parent)
                AddImplementation(parent,pair.Value.Declaration,pair.Value.Declaration.File);
            foreach (var contract in type.AllInterfaces)
            {
                if (ImplementationTarget(contract) is {} definition)
                    AddImplementation(definition,pair.Value.Declaration,pair.Value.Declaration.File);
                foreach (var member in contract.GetMembers())
                    if (ImplementationTarget(member) is {} m && type.FindImplementationForInterfaceMember(member) is {} impl
                        && ImplementationTarget(impl) is {} target)
                    {
                        AddImplementation(m,target.Declaration,pair.Value.Declaration.File);
                    }
            }
        }

        SymbolEntry Writable(int id) => reuse?.Writable(id) ?? Symbols[id];
        SymbolEntry? ImplementationTarget(ISymbol s) => LookupId(s) is int id ? Writable(id) : null;

        // A borrowed entry can still carry the base snapshot's ID. Workers
        // resolve IDs in the current snapshot and leave the graph untouched.
        int? LookupId(ISymbol? s)
        {
            if (s is IMethodSymbol { ReducedFrom: {} method }) s = method;
            if (s == null) return null;
            s = s.OriginalDefinition;
            if (bySymbol.TryGetValue(s,out var entry)) return entry.Id;
            // Roslyn may retarget a referenced symbol to the consuming assembly's framework.
            if (s.Locations.FirstOrDefault() is { SourceTree: {} tree } loc &&
                declarations.TryGetValue((tree,loc.SourceSpan.Start),out var original) &&
                original.Kind == s.Kind && original.Name == s.Name) return bySymbol.GetValueOrDefault(original)?.Id;
            return reuse?.LookupId(s);
        }
        done = 0;
        if (total > 0) progress(new(2,0,total,LineCount,Symbols.Count,Errors,Skipped,References));
        var hintTables = Enumerable.Range(0,workers).Select(_=>new TypeHints()).ToArray();
        Visit(RecordReferences,name=>
        {
            if (reuse!.Previous.assemblyErrors.TryGetValue(name,out var errors))
            {
                assemblyErrors[name]=errors;
                diagnostics.Merge(errors);
                Errors+=errors.Sum(g=>g.Count);
            }
        });

        reuse?.OrderIncomingEdges();

        void RecordReferences(CSharpCompilation compilation,AssemblyLane? lane)
        {
            var local = new ErrorSummary(captureSites:true);
            bool shared = selected==null && compilation.SyntaxTrees.Length >= FileDiagnostics.SharedThreshold;
            OrderedTrees(selected?[compilation.AssemblyName!] ?? compilation.SyntaxTrees, workers, lane, (tree, worker) =>
            {
                var hints=hintTables[worker];
                var edges=new List<(int Target,int? Caller,Hit Hit)>();
                var model = compilation.GetSemanticModel(tree);
                var issues=shared ? System.Collections.Immutable.ImmutableArray<Diagnostic>.Empty : model.GetDiagnostics();
                var file = Files[tree.FilePath];
                var tokens = file.Lines.Select(_ => new List<Piece>()).ToArray();
                var root = tree.GetRoot();
                void Paint(TextSpan span, string style, int? id = null, bool decl = false, int hint = 0)
                {
                    var start = tree.GetLineSpan(span).StartLinePosition;
                    tokens[start.Line].Add(new(start.Character, Math.Min(span.Length,file.Lines[start.Line].Length-start.Character), style, id, decl,hint));
                }
                foreach (var token in root.DescendantTokens())
                {
                    if (!token.IsKind(SyntaxKind.IdentifierToken))
                    {
                        if (token.IsKeyword()) Paint(token.Span, "kw");
                        else if (token.IsKind(SyntaxKind.NumericLiteralToken)) Paint(token.Span, "num");
                        else if (token.IsKind(SyntaxKind.StringLiteralToken)) Paint(token.Span, "str");
                        continue;
                    }
                    bool decl = declarations.TryGetValue((tree,token.SpanStart),out var s);
                    if (!decl && token.Parent is SimpleNameSyntax name)
                        s = model.GetSymbolInfo(name).Symbol;
                    var id = LookupId(s);
                    var entry = id is int symbolId ? Symbols[symbolId] : null;
                    string style = token.Text == "var" ? "kw" : s switch
                    {
                        ITypeSymbol => "type", IMethodSymbol => "method", IFieldSymbol => "field",
                        IEventSymbol or IPropertySymbol => "prop", IParameterSymbol => "param", _ => ""
                    };
                    Paint(token.Span,style,id,decl,hints.Add(s,entry,token.Text=="var"));
                    if (decl || id is not int target) continue;
                    var caller = model.GetEnclosingSymbol(token.SpanStart);
                    var owner = LookupId(caller);
                    var hit = At(token.GetLocation(), owner is int from ? Symbols[from].Signature : caller?.Name ?? "", Symbols[target].Kind,target);
                    edges.Add((target,s is IMethodSymbol?owner:null,hit));
                }
                // "new T()" references both the type and the specific constructor overload.
                foreach (var creation in root.DescendantNodes().OfType<BaseObjectCreationExpressionSyntax>())
                {
                    if (LookupId(model.GetSymbolInfo(creation).Symbol) is not int ctor) continue;
                    var owner = LookupId(model.GetEnclosingSymbol(creation.SpanStart));
                    var token = creation is ObjectCreationExpressionSyntax explicitNew
                        ? explicitNew.Type.GetLastToken() : creation.NewKeyword;
                    var hit = At(token.GetLocation(), owner is int from ? Symbols[from].Signature : "", Symbols[ctor].Kind, ctor);
                    edges.Add((ctor,owner,hit));
                    // Keep T clickable as a type. The "new" keyword links to the constructor.
                    var pos = creation.NewKeyword.GetLocation().GetLineSpan().StartLinePosition;
                    var pieces = tokens[pos.Line];
                    int at = pieces.FindIndex(t => t.Start == pos.Character);
                    if (at >= 0) pieces[at] = pieces[at] with { Id = ctor };
                }
                foreach (var trivia in root.DescendantTrivia().Where(t => t.IsKind(SyntaxKind.SingleLineCommentTrivia)))
                    Paint(trivia.Span,"comment");
                for (int i=0; i<tokens.Length; i++)
                {
                    tokens[i].Sort((a,b) => a.Start.CompareTo(b.Start));
                    file.Tokens[i] = tokens[i].ToArray();
                }
                file.Hints=hints.FinishFile();
                return (issues,edges,file);
            }, (tree,result) =>
            {
                foreach (var diagnostic in result.issues)
                    if (diagnostic.Severity == DiagnosticSeverity.Error) RecordError(diagnostic,tree.FilePath);
                foreach (var (id,caller,hit) in result.edges)
                {
                    var target=Writable(id);
                    reuse?.NoteUsage(target);
                    target.Usages.Add(hit);
                    if(caller is int from) Writable(from).Calls.Add(hit with { Label = target.Signature });
                }
                References+=result.edges.Count;
                Preview?.Complete(result.file);
                if (++done == 1 || done % 10 == 0) progress(new(2,done,total,LineCount,Symbols.Count,Errors,Skipped,References));
            });
            if (shared)
            {
                progress(new(2,done,total,LineCount,Symbols.Count,Errors,Skipped,References) { CheckingDiagnostics=true });
                foreach (var error in FileDiagnostics.InFileOrder(compilation))
                    RecordError(error,error.Location.SourceTree!.FilePath);
                progress(new(2,done,total,LineCount,Symbols.Count,Errors,Skipped,References));
            }

            if (lane==null) SaveErrors();
            else lane.Merges.Add(SaveErrors);

            void SaveErrors()
            {
                if (local.Snapshot() is {Length:>0} groups) assemblyErrors[compilation.AssemblyName!]=groups;
            }

            void RecordError(Diagnostic diagnostic,string path)
            {
                // Use the compiler identity, never parse or export names from CS0012 messages.
                MissingKind? missing=diagnostic.Id=="CS0012" && unity!=null
                    ? unity.MissingReference(compilation.GetUnreferencedAssemblyIdentities(diagnostic).FirstOrDefault()?.Name)
                    : null;
                diagnostics.Add(diagnostic,path,missing);
                local.Add(diagnostic,path,missing);
                if (++Errors <= 3) Console.WriteLine($"Roslyn: {diagnostic.Id} at {path}:{diagnostic.Location.GetLineSpan().StartLinePosition.Line+1}");
            }
        }
    }

    public IEnumerable<Hit> Search(string q, string scope)
    {
        q = q.Trim();
        if (scope is "all" or "symbols")
        {
            foreach (bool prefix in new[]{true,false})
            foreach (var s in Symbols)
            {
                if (s.Kind is "Parameter" or "Local") continue;
                int offset = s.Name.IndexOf(q,StringComparison.OrdinalIgnoreCase);
                if (prefix ? offset == 0 : offset > 0)
                    yield return overlay?.Shared(s)==true ? Shift(s.Declaration) : s.Declaration;
            }
        }
        if (scope is "all" or "files")
            foreach (string path in Files.Keys.Where(f => f.Contains(q,StringComparison.OrdinalIgnoreCase)))
                yield return new(path,1,1,"",Path.GetFileName(path),"File",null,0);
        if (scope is not ("text" or "all") || q.Length == 0) yield break;
        IEnumerable<int> Candidates(CodeIndex index)
        {
            List<int>? shortest = null;
            for (int j=0; j+2<q.Length; j++)
            {
                if (!index.grams.TryGetValue(Key(q,j),out var ids)) return [];
                if (shortest == null || ids.Count < shortest.Count) shortest = ids;
            }
            return shortest!;
        }
        IEnumerable<SourceFile> candidates=files;
        if(q.Length>=3 && !q.Any(char.IsSurrogate))
        {
            candidates=Candidates(this).Select(i=>files[i]);
            if(overlay is {} view)
            {
                var shared=Candidates(view.Basis).Select(i=>view.Basis.files[i])
                    .Where(f=>!view.ChangedText.Contains(f.Path) && Files.ContainsKey(f.Path));
                candidates=shared.Concat(candidates).OrderBy(f=>f.Path,StringComparer.Ordinal);
            }
        }
        foreach (var file in candidates)
        {
            for (int j=0; j<file.Lines.Length; j++)
            {
                var row = file.Lines[j];
                int offset = row.IndexOf(q,StringComparison.OrdinalIgnoreCase);
                if (offset >= 0) yield return new Hit(file.Path,j+1,offset+1,row,"","Text",null,q.Length);
            }
        }
    }
}
