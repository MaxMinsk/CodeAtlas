using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Text;

record Hit(string File, int Line, int Column, string Text, string Label, string Kind, int? Id, int Length);
readonly record struct Piece(int Start, int Length, string Style, int? Id, bool Declaration);
sealed class SourceFile(string path, string[] lines)
{
    public string Path => path;
    public string[] Lines => lines;
    public Piece[][] Tokens { get; } = new Piece[lines.Length][];
    public List<int> Members { get; } = [];
}
record SymbolEntry(int Id, string Name, string Kind, string Signature, Hit Declaration)
{
    public List<Hit> Usages { get; } = [];
    public List<Hit> Implementations { get; } = [];
    public List<Hit> Calls { get; } = [];
}

sealed partial class CodeIndex(string sha)
{
    public string Sha => sha;
    public Dictionary<string,SourceFile> Files { get; } = [];
    public List<SymbolEntry> Symbols { get; } = [];
    public Revision[] History { get; private set; } = [];
    public DateTimeOffset Indexed { get; private set; }
    public int LineCount { get; private set; }
    public int Skipped { get; private set; }
    public int Errors { get; private set; }
    public ErrorGroup[] Diagnostics { get; private set; } = [];
    public double Seconds { get; private set; }
    public long References { get; private set; }
    private readonly List<SourceFile> files = [];
    // Trigram postings point to files, not individual lines. Recheck candidates for exact matches.
    private readonly Dictionary<long,List<int>> grams = [];
    private static long Key(string s, int i) => ((long)char.ToUpperInvariant(s[i]) << 32)
        | ((long)char.ToUpperInvariant(s[i+1]) << 16) | char.ToUpperInvariant(s[i+2]);

    private void AddFile(SourceFile file)
    {
        int id = files.Count;
        files.Add(file);
        Files.Add(file.Path, file);
        LineCount += file.Lines.Length;
        foreach (var row in file.Lines)
        for (int j=0; j+2<row.Length; j++)
        {
            long key = Key(row,j);
            if (!grams.TryGetValue(key,out var ids)) grams[key] = ids = [];
            if (ids.Count == 0 || ids[^1] != id) ids.Add(id);
        }
    }

    public static CodeIndex Build(GitSource git, string sha, Options options, Action<Stage> progress, ErrorSummary diagnostics)
    {
        var time = System.Diagnostics.Stopwatch.StartNew();
        var index = new CodeIndex(sha) { History = git.History(sha) };
        var trees = new List<SyntaxTree>();
        var parse = new CSharpParseOptions(preprocessorSymbols:options.Defines);
        int total = 0, read = 0;
        foreach (var (file,code) in git.Sources(sha, options, n=>total=n))
        {
            if (read % 25 == 0) progress(new(0,read,total,index.LineCount,0,0,index.Skipped));
            read++;
            if (code == null) { index.Skipped++; continue; }
            index.AddFile(new SourceFile(file,code.Split('\n')));
            if (!options.TextOnly) trees.Add(CSharpSyntaxTree.ParseText(code, parse, path:file));
        }
        if (index.Files.Count == 0)
            throw new InvalidOperationException($"No C# files in {sha[..7]} for the selected paths ({index.Skipped} skipped). Check --ref and --include.");
        if (!options.TextOnly)
        {
            progress(new(1,0,trees.Count,index.LineCount,0,0,index.Skipped));
            var references = ((string)AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES")!)
                .Split(Path.PathSeparator).Where(p => Path.GetDirectoryName(p) == Path.GetDirectoryName(typeof(object).Assembly.Location))
                .Concat(options.Libraries).Distinct().Select(p => MetadataReference.CreateFromFile(p));
            var compilation = CSharpCompilation.Create("CodeAtlasSnapshot",trees,references,
                new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary, nullableContextOptions:NullableContextOptions.Enable,
                    allowUnsafe:true, concurrentBuild:false));
            index.Bind(compilation,progress,diagnostics);
            index.Diagnostics = diagnostics.Snapshot();
        }
        index.Indexed = DateTimeOffset.UtcNow;
        index.Seconds = Math.Round(time.Elapsed.TotalSeconds,2);
        index.References = index.Symbols.Sum(s => (long)s.Usages.Count);
        return index;
    }

    private static string Kind(ISymbol? s) => s switch
    {
        INamedTypeSymbol t => t.TypeKind.ToString(),
        IMethodSymbol { MethodKind: MethodKind.Constructor } => "Constructor",
        _ => s?.Kind.ToString() ?? ""
    };

    private void Bind(CSharpCompilation compilation, Action<Stage> progress, ErrorSummary diagnostics)
    {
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
        foreach (var tree in compilation.SyntaxTrees)
        {
            var model = compilation.GetSemanticModel(tree);
            if (done++ % 25 == 0) progress(new(1,done-1,Files.Count,LineCount,Symbols.Count,Errors,Skipped));
            foreach (var node in tree.GetRoot().DescendantNodes())
            {
                if (node is not (BaseTypeDeclarationSyntax or BaseMethodDeclarationSyntax or PropertyDeclarationSyntax
                or VariableDeclaratorSyntax or ParameterSyntax or LocalFunctionStatementSyntax)) continue;
                var s = model.GetDeclaredSymbol(node);
                if (s?.Locations.FirstOrDefault(l => l.SourceTree == tree && node.Span.Contains(l.SourceSpan)) is not {} loc) continue;
                declarations[(tree,loc.SourceSpan.Start)] = s;
                if (bySymbol.ContainsKey(s)) continue;
                int id = Symbols.Count;
                string name = Kind(s) == "Constructor" ? s.ContainingType.Name : s.Name;
                string signature = s.ToDisplayString(SymbolDisplayFormat.MinimallyQualifiedFormat);
                var entry = new SymbolEntry(id,name,Kind(s),signature,At(loc,signature,Kind(s),id));
                Symbols.Add(entry);
                if (entry.Kind is not ("Parameter" or "Local")) Files[tree.FilePath].Members.Add(id);
                bySymbol[s] = entry;
            }
        }
        foreach (var pair in bySymbol)
        {
            if (pair.Key is not INamedTypeSymbol type) continue;
            if (type.BaseType != null && bySymbol.TryGetValue(type.BaseType.OriginalDefinition, out var parent))
                parent.Implementations.Add(pair.Value.Declaration);
            foreach (var contract in type.AllInterfaces)
            {
                if (bySymbol.TryGetValue(contract.OriginalDefinition, out var definition))
                    definition.Implementations.Add(pair.Value.Declaration);
                foreach (var member in contract.GetMembers())
                    if (bySymbol.TryGetValue(member.OriginalDefinition, out var m) && type.FindImplementationForInterfaceMember(member) is {} impl
                        && bySymbol.TryGetValue(impl, out var target))
                        m.Implementations.Add(target.Declaration);
            }
        }

        SymbolEntry? Lookup(ISymbol? s)
        {
            if (s is IMethodSymbol { ReducedFrom: {} method }) s = method;
            return s == null ? null : bySymbol.GetValueOrDefault(s.OriginalDefinition);
        }
        done = 0;
        foreach (var tree in compilation.SyntaxTrees)
        {
            if (done++ % 10 == 0) progress(new(2,done-1,Files.Count,LineCount,Symbols.Count,Errors,Skipped,References));
            var model = compilation.GetSemanticModel(tree);
            foreach (var diagnostic in model.GetDiagnostics())
            {
                if (diagnostic.Severity != DiagnosticSeverity.Error) continue;
                diagnostics.Add(diagnostic,tree.FilePath);
                if (++Errors <= 3) Console.WriteLine($"Roslyn: {diagnostic.Id} at {tree.FilePath}:{diagnostic.Location.GetLineSpan().StartLinePosition.Line+1}");
            }
            var file = Files[tree.FilePath];
            var tokens = file.Lines.Select(_ => new List<Piece>()).ToArray();
            var root = tree.GetRoot();
            void Paint(TextSpan span, string style, int? id = null, bool decl = false)
            {
                var start = tree.GetLineSpan(span).StartLinePosition;
                tokens[start.Line].Add(new(start.Character, Math.Min(span.Length,file.Lines[start.Line].Length-start.Character), style, id, decl));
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
                var entry = Lookup(s);
                string style = token.Text == "var" ? "kw" : s switch
                {
                    ITypeSymbol => "type", IMethodSymbol => "method", IFieldSymbol => "field",
                    IEventSymbol or IPropertySymbol => "prop", IParameterSymbol => "param", _ => ""
                };
                Paint(token.Span,style,entry?.Id,decl);
                if (decl || entry == null) continue;
                var caller = model.GetEnclosingSymbol(token.SpanStart);
                var owner = Lookup(caller);
                var hit = At(token.GetLocation(), owner?.Signature ?? caller?.Name ?? "", entry.Kind,entry.Id);
                entry.Usages.Add(hit);
                References++;
                if (s is IMethodSymbol && owner != null)
                    owner.Calls.Add(hit with { Label = entry.Signature });
            }
            // "new T()" references both the type and the specific constructor overload.
            foreach (var creation in root.DescendantNodes().OfType<BaseObjectCreationExpressionSyntax>())
            {
                var ctor = Lookup(model.GetSymbolInfo(creation).Symbol);
                if (ctor == null) continue;
                var owner = Lookup(model.GetEnclosingSymbol(creation.SpanStart));
                var token = creation is ObjectCreationExpressionSyntax explicitNew
                    ? explicitNew.Type.GetLastToken() : creation.NewKeyword;
                var hit = At(token.GetLocation(), owner?.Signature ?? "", ctor.Kind, ctor.Id);
                ctor.Usages.Add(hit);
                References++;
                owner?.Calls.Add(hit with { Label = ctor.Signature });
                // Keep T clickable as a type. The "new" keyword links to the constructor.
                var pos = creation.NewKeyword.GetLocation().GetLineSpan().StartLinePosition;
                var pieces = tokens[pos.Line];
                int at = pieces.FindIndex(t => t.Start == pos.Character);
                if (at >= 0) pieces[at] = pieces[at] with { Id = ctor.Id };
            }
            foreach (var trivia in root.DescendantTrivia().Where(t => t.IsKind(SyntaxKind.SingleLineCommentTrivia)))
                Paint(trivia.Span,"comment");
            for (int i=0; i<tokens.Length; i++)
            {
                tokens[i].Sort((a,b) => a.Start.CompareTo(b.Start));
                file.Tokens[i] = tokens[i].ToArray();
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
                if (prefix ? offset == 0 : offset > 0) yield return s.Declaration;
            }
        }
        if (scope is "all" or "files")
            foreach (string path in Files.Keys.Where(f => f.Contains(q,StringComparison.OrdinalIgnoreCase)))
                yield return new(path,1,1,"",Path.GetFileName(path),"File",null,0);
        if (scope is not ("text" or "all") || q.Length == 0) yield break;
        IEnumerable<int> candidates = Enumerable.Range(0,files.Count);
        if (q.Length >= 3 && !q.Any(char.IsSurrogate))
        {
            List<int>? shortest = null;
            for (int j=0; j+2<q.Length; j++)
            {
                if (!grams.TryGetValue(Key(q,j),out var ids)) yield break;
                if (shortest == null || ids.Count < shortest.Count) shortest = ids;
            }
            candidates = shortest!;
        }
        foreach (int i in candidates)
        {
            var file = files[i];
            for (int j=0; j<file.Lines.Length; j++)
            {
                var row = file.Lines[j];
                int offset = row.IndexOf(q,StringComparison.OrdinalIgnoreCase);
                if (offset >= 0) yield return new Hit(file.Path,j+1,offset+1,row,"","Text",null,q.Length);
            }
        }
    }
}
