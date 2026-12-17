using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Text;

record Hit(string File, int Line, int Column, string Text, string Label, string Kind, int? Id, int Length);
record Piece(int Start, int Length, string Style, int? Id, bool Declaration);
record SourceFile(string Path, string[] Lines, List<Piece>[] Tokens, List<Annotation> Blame);
record SymbolEntry(int Id, string Name, string Kind, string Signature, Hit Declaration)
{
    public List<Hit> Usages { get; } = [];
    public List<Hit> Implementations { get; } = [];
    public List<Hit> Calls { get; } = [];
}

sealed class CodeIndex(string sha)
{
    public string Sha => sha;
    public Dictionary<string,SourceFile> Files { get; } = [];
    public List<SymbolEntry> Symbols { get; } = [];
    public Revision[] History { get; private set; } = [];
    public DateTimeOffset Indexed { get; private set; }
    private readonly List<Hit> lines = [];
    private readonly Dictionary<string,List<int>> grams = [];

    public static CodeIndex Build(DemoGit git, string sha)
    {
        var index = new CodeIndex(sha) { History = git.History(sha) };
        var trees = new List<SyntaxTree>();
        foreach (string file in git.Run("ls-tree", "-r", "--name-only", sha, "--", "Starfall.Core").Split('\n'))
        {
            if (!file.EndsWith(".cs")) continue;
            string code = git.Run("show", $"{sha}:{file}");
            var tree = CSharpSyntaxTree.ParseText(code, path:file);
            trees.Add(tree);
            string[] rows = code.Split('\n');
            index.Files[file] = new(file, rows, rows.Select(_ => new List<Piece>()).ToArray(), git.Blame(sha,file));
            for (int i = 0; i < rows.Length; i++)
            {
                string text = rows[i].ToLowerInvariant();
                for (int j = 0; j <= text.Length - 3; j++)
                {
                    string gram = text.Substring(j,3);
                    if (!index.grams.TryGetValue(gram, out var ids)) index.grams[gram] = ids = [];
                    if (ids.Count == 0 || ids[^1] != index.lines.Count) ids.Add(index.lines.Count);
                }
                index.lines.Add(new(file,i+1,1,rows[i],"", "Text",null,0));
            }
        }
        // The demo has a single assembly with framework references only.
        var references = ((string)AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES")!)
            .Split(Path.PathSeparator).Where(p => Path.GetDirectoryName(p) == Path.GetDirectoryName(typeof(object).Assembly.Location))
            .Select(p => MetadataReference.CreateFromFile(p));
        var compilation = CSharpCompilation.Create("Starfall.Core", trees, references,
            new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary, nullableContextOptions:NullableContextOptions.Enable));
        var errors = compilation.GetDiagnostics().Where(d => d.Severity == DiagnosticSeverity.Error).Take(5).ToArray();
        if (errors.Length > 0 || trees.Count == 0)
            throw new InvalidOperationException("Cannot index Starfall: " + string.Join("\n", errors.Select(e => e.ToString())));
        index.Bind(compilation);
        index.Indexed = DateTimeOffset.UtcNow;
        return index;
    }

    private static string Kind(ISymbol? s) => s switch
    {
        INamedTypeSymbol t => t.TypeKind.ToString(),
        IMethodSymbol { MethodKind: MethodKind.Constructor } => "Constructor",
        _ => s?.Kind.ToString() ?? ""
    };

    private void Bind(CSharpCompilation compilation)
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
        var models = compilation.SyntaxTrees.Select(t => compilation.GetSemanticModel(t)).ToArray();
        foreach (var model in models)
        foreach (var node in model.SyntaxTree.GetRoot().DescendantNodes())
        {
            if (node is not (BaseTypeDeclarationSyntax or BaseMethodDeclarationSyntax or PropertyDeclarationSyntax
                or VariableDeclaratorSyntax or ParameterSyntax or LocalFunctionStatementSyntax)) continue;
            var s = model.GetDeclaredSymbol(node);
            if (s?.Locations.FirstOrDefault() is not { IsInSource:true } loc) continue;
            int id = Symbols.Count;
            string name = Kind(s) == "Constructor" ? s.ContainingType.Name : s.Name;
            string signature = s.ToDisplayString(SymbolDisplayFormat.MinimallyQualifiedFormat);
            var entry = new SymbolEntry(id, name, Kind(s), signature, At(loc,signature,Kind(s),id));
            Symbols.Add(entry);
            bySymbol[s] = entry;
            declarations[(model.SyntaxTree,loc.SourceSpan.Start)] = s;
        }
        foreach (var pair in bySymbol)
        {
            if (pair.Key is not INamedTypeSymbol type) continue;
            if (type.BaseType != null && bySymbol.TryGetValue(type.BaseType, out var parent))
                parent.Implementations.Add(pair.Value.Declaration);
            foreach (var contract in type.AllInterfaces)
            {
                if (bySymbol.TryGetValue(contract, out var definition))
                    definition.Implementations.Add(pair.Value.Declaration);
                foreach (var member in contract.GetMembers())
                    if (bySymbol.TryGetValue(member, out var m) && type.FindImplementationForInterfaceMember(member) is {} impl
                        && bySymbol.TryGetValue(impl, out var target))
                        m.Implementations.Add(target.Declaration);
            }
        }

        SymbolEntry? Lookup(ISymbol? s) => s == null ? null : bySymbol.GetValueOrDefault(s.OriginalDefinition);
        foreach (var model in models)
        {
            var tree = model.SyntaxTree;
            var file = Files[tree.FilePath];
            var root = tree.GetRoot();
            void Paint(TextSpan span, string style, int? id = null, bool decl = false)
            {
                var start = tree.GetLineSpan(span).StartLinePosition;
                file.Tokens[start.Line].Add(new(start.Character, span.Length, style, id, decl));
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
                owner?.Calls.Add(hit with { Label = ctor.Signature });
                // Keep T clickable as a type. The "new" keyword links to the constructor.
                var pos = creation.NewKeyword.GetLocation().GetLineSpan().StartLinePosition;
                var pieces = file.Tokens[pos.Line];
                int at = pieces.FindIndex(t => t.Start == pos.Character);
                if (at >= 0) pieces[at] = pieces[at] with { Id = ctor.Id };
            }
            foreach (var trivia in root.DescendantTrivia().Where(t => t.IsKind(SyntaxKind.SingleLineCommentTrivia)))
                Paint(trivia.Span,"comment");
            foreach (var row in file.Tokens) row.Sort((a,b) => a.Start.CompareTo(b.Start));
        }
    }

    public IEnumerable<Hit> Search(string q, string scope)
    {
        q = q.Trim().ToLowerInvariant();
        if (scope is "all" or "symbols")
            foreach (var s in Symbols.Where(s => s.Kind is not ("Parameter" or "Local"))
                .Where(s => s.Name.Contains(q,StringComparison.OrdinalIgnoreCase))
                .OrderByDescending(s => s.Name.StartsWith(q,StringComparison.OrdinalIgnoreCase)))
                yield return s.Declaration;
        if (scope is "all" or "files")
            foreach (string path in Files.Keys.Where(f => f.Contains(q,StringComparison.OrdinalIgnoreCase)))
                yield return new(path,1,1,"",Path.GetFileName(path),"File",null,0);
        if (scope is not ("text" or "all") || q.Length == 0) yield break;
        IEnumerable<int> candidates = q.Length < 3 ? Enumerable.Range(0,lines.Count) : grams.GetValueOrDefault(q[..3]) ?? [];
        foreach (int i in candidates)
        {
            var hit = lines[i];
            int offset = hit.Text.IndexOf(q,StringComparison.OrdinalIgnoreCase);
            if (offset >= 0) yield return hit with { Column = offset+1, Length = q.Length };
        }
    }
}
