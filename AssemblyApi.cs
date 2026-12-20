using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Text;

static class AssemblyApi
{
    public static bool Same(string path, string[] before, string[] after, UnityGraph graph,
        Dictionary<(int Line, int Column), (int Line, int Column)> moves, bool allowHelpers)
    {
        if (graph.ParseOptions(path) is not { } parse) return false;
        var original = CSharpSyntaxTree.ParseText(string.Join('\n', before), parse, path).GetRoot();
        var changed = CSharpSyntaxTree.ParseText(string.Join('\n', after), parse, path).GetRoot();
        if (original.ContainsDiagnostics || changed.ContainsDiagnostics) return false;
        return SameDeclarations(original, changed, moves, false) || (allowHelpers && SameDeclarations(original, changed, moves, true));
    }

    // File reuse requires a stricter proof than skipping downstream assemblies.
    // Even a new private helper can change binding elsewhere in a partial type.
    public static SyntaxTree? MethodEdit(string path, string[] before, string[] after, UnityGraph graph,
        Dictionary<(int Line, int Column), (int Line, int Column)> moves)
    {
        if (graph.ParseOptions(path) is not { } parse) return null;
        var original = CSharpSyntaxTree.ParseText(string.Join('\n', before), parse, path).GetRoot();
        var tree = CSharpSyntaxTree.ParseText(string.Join('\n', after), parse, path);
        var changed = tree.GetRoot();
        static bool Supported(SyntaxNode root) => !root.ContainsDiagnostics &&
            !root.DescendantNodes().Any(n => n is GlobalStatementSyntax ||
                n is TypeDeclarationSyntax type && type.Modifiers.Any(SyntaxKind.PartialKeyword));
        return Supported(original) && Supported(changed) &&
            SameDeclarations(original, changed, moves, false, methodsOnly: true) ? tree : null;
    }

    private static bool SameDeclarations(SyntaxNode original, SyntaxNode changed,
        Dictionary<(int Line, int Column), (int Line, int Column)> moves, bool omitPrivateHelpers, bool methodsOnly = false)
    {
        var oldDeclarations = new Declarations(omitPrivateHelpers, methodsOnly);
        var newDeclarations = new Declarations(omitPrivateHelpers, methodsOnly);
        if (!SyntaxFactory.AreEquivalent(oldDeclarations.Visit(original), newDeclarations.Visit(changed))) return false;

        var oldTokens = oldDeclarations.Tokens(original);
        var newTokens = newDeclarations.Tokens(changed);
        if (oldTokens.Length != newTokens.Length) return false;
        for (int i = 0; i < oldTokens.Length; i++)
            if (oldTokens[i].RawKind != newTokens[i].RawKind || oldTokens[i].ValueText != newTokens[i].ValueText) return false;
        // A directive is trivia, but moving it across a declaration can change that declaration's meaning.
        if (!Directives(original, oldTokens).SequenceEqual(Directives(changed, newTokens))) return false;
        for (int i = 0; i < oldTokens.Length; i++) moves[Position(oldTokens[i])] = Position(newTokens[i]);
        return true;
    }

    private static (int Line, int Column) Position(SyntaxToken token)
    {
        var pos = token.GetLocation().GetLineSpan().StartLinePosition;
        return (pos.Line + 1, pos.Character + 1);
    }

    private static IEnumerable<(int Token, string Text)> Directives(SyntaxNode root, SyntaxToken[] tokens)
    {
        if (!root.ContainsDirectives) yield break;
        int index = 0;
        foreach (var trivia in root.DescendantTrivia().Where(trivia => trivia.IsDirective))
        {
            while (index < tokens.Length && tokens[index].SpanStart < trivia.SpanStart) index++;
            yield return (index, trivia.ToFullString());
        }
    }

    private sealed class Declarations(bool omitPrivateHelpers, bool methodsOnly) : CSharpSyntaxRewriter
    {
        private static readonly BlockSyntax EmptyBlock = SyntaxFactory.Block();
        private static readonly ArrowExpressionClauseSyntax EmptyExpression = SyntaxFactory.ArrowExpressionClause(
            SyntaxFactory.LiteralExpression(SyntaxKind.NullLiteralExpression));
        private readonly HashSet<(TextSpan Span, int Kind)> omitted = [];
        private readonly HashSet<TextSpan> semicolons = [];

        private static (TextSpan Span, int Kind) Key(SyntaxNode node) => (node.Span, node.RawKind);
        public SyntaxToken[] Tokens(SyntaxNode root) => root.DescendantTokens(node => !omitted.Contains(Key(node)))
            .Where(token => token.Span.Length > 0 && !semicolons.Contains(token.Span)).ToArray();

        public override SyntaxNode? Visit(SyntaxNode? node) => node switch
        {
            {} item when omitted.Contains(Key(item)) => null,
            {} item when methodsOnly && item is not MethodDeclarationSyntax => base.Visit(item),
            BaseMethodDeclarationSyntax method when method is not DestructorDeclarationSyntax
                && CanIgnore(method.Modifiers, method.Body, method.ExpressionBody) =>
                Standardize(method),
            AccessorDeclarationSyntax accessor when CanIgnore(accessor.Modifiers, accessor.Body, accessor.ExpressionBody) =>
                Standardize(accessor),
            PropertyDeclarationSyntax { ExpressionBody: {} expression } property => property.WithExpressionBody(Omit(expression)),
            IndexerDeclarationSyntax { ExpressionBody: {} expression } indexer => indexer.WithExpressionBody(Omit(expression)),
            _ => base.Visit(node)
        };

        public override SyntaxNode? VisitClassDeclaration(ClassDeclarationSyntax node)
        {
            // Ordinary class methods default to private. Only omit isolated helpers:
            // no partial declarations, interface methods, overload sets or virtual slots.
            if (omitPrivateHelpers && (node.BaseList == null || node.Modifiers.Any(SyntaxKind.SealedKeyword)) &&
                !node.Modifiers.Any(SyntaxKind.PartialKeyword))
            {
                var names = node.Members.SelectMany(MemberNames).ToLookup(name => name, StringComparer.Ordinal);
                foreach (var method in node.Members.OfType<MethodDeclarationSyntax>())
                {
                    string name = method.Identifier.ValueText;
                    if (PlainPrivateHelper(method) && name != node.Identifier.ValueText && names[name].Count() == 1 &&
                        name is not ("Equals" or "Finalize" or "GetHashCode" or "GetType" or "MemberwiseClone" or "ReferenceEquals" or "ToString"))
                        omitted.Add(Key(method));
                }
            }
            return base.VisitClassDeclaration(node);
        }

        private BaseMethodDeclarationSyntax Standardize(BaseMethodDeclarationSyntax method)
        {
            OmitImplementation(method.Body, method.ExpressionBody, method.SemicolonToken);
            return method.WithBody(EmptyBlock).WithExpressionBody(null).WithSemicolonToken(default);
        }

        private AccessorDeclarationSyntax Standardize(AccessorDeclarationSyntax accessor)
        {
            OmitImplementation(accessor.Body, accessor.ExpressionBody, accessor.SemicolonToken);
            return accessor.WithBody(EmptyBlock).WithExpressionBody(null).WithSemicolonToken(default);
        }

        private ArrowExpressionClauseSyntax Omit(ArrowExpressionClauseSyntax expression)
        {
            omitted.Add(Key(expression));
            return EmptyExpression;
        }

        private void OmitImplementation(BlockSyntax? body, ArrowExpressionClauseSyntax? expression, SyntaxToken semicolon)
        {
            if (body != null) omitted.Add(Key(body));
            if (expression != null) omitted.Add(Key(expression));
            if (semicolon.RawKind != 0) semicolons.Add(semicolon.Span);
        }

        private static bool CanIgnore(SyntaxTokenList modifiers, BlockSyntax? body, ArrowExpressionClauseSyntax? expression)
        {
            // Preserve semicolon-only declarations and implementation forms that affect synthesized members.
            if (modifiers.Any(SyntaxKind.PartialKeyword)) return false;
            return (body ?? (SyntaxNode?)expression) is { } implementation &&
                !implementation.DescendantNodes().Any(node => node is YieldStatementSyntax);
        }

        private static bool PlainPrivateHelper(MethodDeclarationSyntax method) =>
            method.Modifiers.All(modifier => modifier.Kind() is
                SyntaxKind.PrivateKeyword or SyntaxKind.StaticKeyword) && method.ExplicitInterfaceSpecifier == null &&
            !method.ContainsDirectives && !method.DescendantNodes().Any(node => node is AttributeListSyntax) &&
            CanIgnore(method.Modifiers, method.Body, method.ExpressionBody);

        private static IEnumerable<string> MemberNames(MemberDeclarationSyntax member) => member switch
        {
            BaseFieldDeclarationSyntax field => field.Declaration.Variables.Select(v => v.Identifier.ValueText),
            MethodDeclarationSyntax method => [method.Identifier.ValueText],
            PropertyDeclarationSyntax property => [property.Identifier.ValueText],
            EventDeclarationSyntax evt => [evt.Identifier.ValueText],
            BaseTypeDeclarationSyntax type => [type.Identifier.ValueText],
            DelegateDeclarationSyntax type => [type.Identifier.ValueText],
            _ => []
        };
    }
}
