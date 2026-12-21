using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Text;

// Line numbers are physical (not #line mapped), one-based and inclusive.
record SemanticBlock(int OldStart, int OldCount, int NewStart, int NewCount);
record SemanticMember(string Name, string Kind, int OldStart, int OldEnd, int NewStart, int NewEnd, bool Moved,
    bool StandaloneMethod=false);
record TypeScope(string Name, int Start, int End);
record SemanticComparison(bool Parsed, SemanticMember[] Members, string Kind,
    string[]? BlockKinds = null, TypeScope[]? Types = null);

internal static class SemanticComparer
{
    public static SemanticComparison Compare(string path, string[] before, string[] after,
        CSharpParseOptions options, CancellationToken token, SemanticBlock[]? blocks = null,
        Action<MemberDeclarationSyntax?,MemberDeclarationSyntax?>? changed = null) =>
        CompareWithRoots(path,before,after,options,token,out _,out _,blocks,changed);

    // Keep syntax roots out of cached comparison results. The agent also needs
    // the type headers from this exact parse while processing a single file.
    internal static SemanticComparison CompareWithRoots(string path,string[] before,string[] after,
        CSharpParseOptions options,CancellationToken token,out SyntaxNode oldRoot,out SyntaxNode newRoot,
        SemanticBlock[]? blocks=null,Action<MemberDeclarationSyntax?,MemberDeclarationSyntax?>? changed=null)
    {
        token.ThrowIfCancellationRequested();
        var left = new Document(before, options, path, token);
        var right = new Document(after, options, path, token);
        oldRoot=left.Root;
        newRoot=right.Root;
        if (!left.Valid || !right.Valid)
            return new(false, [], "modified", blocks?.Select(_ => "modified").ToArray(), []);

        string Classify(TextSpan oldSpan, TextSpan newSpan)
        {
            var a = left.Slice(oldSpan);
            var b = right.Slice(newSpan);
            if (a == null || b == null || a.Value.Leading != b.Value.Leading || a.Value.Trailing != b.Value.Trailing)
                return "modified";
            bool comments = false;
            int i = a.Value.Start, j = b.Value.Start;
            while (i < a.Value.End || j < b.Value.End)
            {
                token.ThrowIfCancellationRequested();
                var x = i < a.Value.End ? left.Pieces[i] : default;
                var y = j < b.Value.End ? right.Pieces[j] : default;
                if (x.Kind == y.Kind && x.Text == y.Text) { i++; j++; }
                else if (x.Comment || y.Comment)
                {
                    comments = true;
                    if (x.Comment) i++;
                    if (y.Comment) j++;
                }
                else return "modified";
            }
            if (comments) return "comments";
            return left.Text.AsSpan(oldSpan.Start, oldSpan.Length).SequenceEqual(
                right.Text.AsSpan(newSpan.Start, newSpan.Length)) ? "unchanged" : "format";
        }

        var kind = before.Length == 0 && after.Length != 0 ? "added" :
            after.Length == 0 && before.Length != 0 ? "removed" :
            Classify(new(0, left.Text.Length), new(0, right.Text.Length));
        var blockKinds = blocks?.Select(block =>
        {
            token.ThrowIfCancellationRequested();
            return left.Lines(block.OldStart, block.OldCount) is { } oldSpan &&
                   right.Lines(block.NewStart, block.NewCount) is { } newSpan
                ? Classify(oldSpan, newSpan) : "modified";
        }).ToArray();

        var pairs = new Dictionary<Member, Member>();
        var used = new HashSet<Member>();
        // Prefer exact overloads. Only pair a signature edit if one candidate
        // remains on each side, never by the declaration's line number.
        foreach (bool exact in new[] { true, false })
        {
            var old = left.Members.Where(m => !used.Contains(m)).ToLookup(m => m.Key(exact));
            foreach (var group in right.Members.Where(m => !pairs.ContainsKey(m)).GroupBy(m => m.Key(exact)))
            {
                token.ThrowIfCancellationRequested();
                var previous = old[group.Key];
                if (group.Count() != 1 || previous.Count() != 1) continue;
                pairs.Add(group.First(), previous.First());
                used.Add(previous.First());
            }
        }
        var result = new List<SemanticMember>();
        foreach (var current in right.Members)
        {
            token.ThrowIfCancellationRequested();
            pairs.TryGetValue(current, out var previous);
            var memberKind = previous == null ? "added" : Classify(previous.Span, current.Span);
            if(memberKind is "added" or "modified")changed?.Invoke(previous?.Node,current.Node);
            result.Add(new(current.Name, memberKind, previous?.Start ?? 0, previous?.End ?? 0,
                current.Start, current.End, false,current.StandaloneMethod && previous?.StandaloneMethod!=false));
        }
        foreach (var scope in right.Members.Where(pairs.ContainsKey).GroupBy(m => m.Container))
            MarkMoves(scope.ToArray(), pairs, result, blocks, token);
        foreach (var previous in left.Members.Where(m => !used.Contains(m)))
        {
            changed?.Invoke(previous.Node,null);
            result.Add(new(previous.Name, "removed", previous.Start, previous.End, 0, 0, false,previous.StandaloneMethod));
        }
        return new(true, result.ToArray(), kind, blockKinds, right.Types.ToArray());
    }

    // A moved declaration changes its order relative to its siblings. Keep a
    // longest increasing subsequence of original positions, preferring those
    // anchored by Git's unchanged lines on ties. Prefix maxima avoid comparing
    // every declaration to every other declaration in a large type.
    private static void MarkMoves(Member[] members, Dictionary<Member, Member> pairs,
        List<SemanticMember> result, SemanticBlock[]? blocks, CancellationToken token)
    {
        if (members.Length < 2) return;
        var positions = members.Select(m => pairs[m].Index).Order().ToArray();
        if (members.Select(m => pairs[m].Index).SequenceEqual(positions)) return;
        bool Anchored(int line, bool old)
        {
            if (blocks == null) return false;
            int low = 0, high = blocks.Length;
            while (low < high)
            {
                int mid = (low + high) >> 1;
                var block = blocks[mid];
                int start = old ? block.OldStart : block.NewStart;
                int count = old ? block.OldCount : block.NewCount;
                if (line < start) high = mid;
                else if (line - start >= count) low = mid + 1;
                else return false;
            }
            return true;
        }
        var best = new (int Length, int Stable, int Tail)[members.Length + 1];
        var previous = new int[members.Length];
        (int Length, int Stable, int Tail) Prefix(int rank)
        {
            (int Length, int Stable, int Tail) value = (0, 0, -1);
            for (; rank > 0; rank -= rank & -rank)
                if (best[rank].CompareTo(value) > 0) value = best[rank];
            return value;
        }
        for (int i = 0; i < members.Length; i++)
        {
            token.ThrowIfCancellationRequested();
            int index = members[i].Index;
            int rank = Array.BinarySearch(positions, pairs[members[i]].Index) + 1;
            var prior = Prefix(rank - 1);
            previous[i] = prior.Length == 0 ? -1 : prior.Tail;
            var item = result[index];
            int stable = Anchored(item.OldStart, true) && Anchored(item.NewStart, false) ? 2 :
                item.Kind == "modified" ? 0 : 1;
            var next = (prior.Length + 1, prior.Stable + stable, i);
            for (int j = rank; j < best.Length; j += j & -j)
                if (next.CompareTo(best[j]) > 0) best[j] = next;
        }
        int tail = Prefix(members.Length).Tail;
        for (int i = members.Length - 1; i >= 0; i--)
        {
            if (i == tail) tail = previous[i];
            else result[members[i].Index] = result[members[i].Index] with { Moved = true };
        }
    }

    private sealed record Member(string Container, string Label, string Signature, int Kind,
        TextSpan Span, int Start, int End, int Index, bool StandaloneMethod, MemberDeclarationSyntax Node)
    {
        public string Name => Label + Signature;
        public (string, int, string, string) Key(bool exact) => (Container, Kind, Label, exact ? Signature : "");
    }

    private readonly record struct Piece(TextSpan Span, SyntaxKind Kind, string Text, bool Comment);
    private sealed class Document
    {
        public readonly SyntaxNode Root;
        public readonly bool Valid;
        public readonly string Text;
        public readonly List<Piece> Pieces = [];
        public readonly List<Member> Members = [];
        public readonly List<TypeScope> Types = [];
        private readonly TextLineCollection lines;
        private readonly int count;

        public Document(string[] source, CSharpParseOptions options, string path, CancellationToken token)
        {
            count = source.Length;
            Text = string.Join('\n', source);
            var tree = CSharpSyntaxTree.ParseText(Text, options, path, cancellationToken: token);
            lines = tree.GetText(token).Lines;
            var root = Root = tree.GetRoot(token);
            // Git counts LF-delimited lines. Roslyn also treats Unicode line
            // separators as newlines. Never emit locations in a different grid.
            Valid = (count == 0 || count == lines.Count) &&
                (!root.ContainsDiagnostics || !tree.GetDiagnostics(token).Any(d => d.Severity == DiagnosticSeverity.Error));
            if (!Valid) return;
            foreach (var item in root.DescendantTokens())
            {
                token.ThrowIfCancellationRequested();
                Trivia(item.LeadingTrivia);
                if (item.Span.Length != 0) Pieces.Add(new(item.Span, item.Kind(), item.Text, false));
                Trivia(item.TrailingTrivia);
            }
            foreach (var node in root.DescendantNodes(n => n is CompilationUnitSyntax or BaseNamespaceDeclarationSyntax
                or BaseTypeDeclarationSyntax).OfType<MemberDeclarationSyntax>())
            {
                token.ThrowIfCancellationRequested();
                if (node is BaseNamespaceDeclarationSyntax or GlobalStatementSyntax) continue;
                string owner = string.Join(".", node.Ancestors().OfType<BaseTypeDeclarationSyntax>().Reverse().Select(TypeName));
                string prefix = owner == "" ? "" : owner + ".";
                if (node is BaseTypeDeclarationSyntax type)
                {
                    Types.Add(new(prefix + TypeName(type), Line(type.SpanStart), Line(type.Span.End - 1)));
                    continue;
                }
                if (Describe(node) is not { } name) continue;
                var ns = string.Join(".", node.Ancestors().OfType<BaseNamespaceDeclarationSyntax>().Reverse().Select(n => Compact(n.Name)));
                int start = node.GetLeadingTrivia().FirstOrDefault(IsComment) is { RawKind: not 0 } doc ? doc.FullSpan.Start : node.SpanStart;
                int end = node.GetTrailingTrivia().LastOrDefault(IsComment) is { RawKind: not 0 } tail ? tail.FullSpan.End : node.Span.End;
                start = Math.Max(node.FullSpan.Start, lines.GetLineFromPosition(start).Start);
                // A compact view may replace entire lines only. Never fold a
                // neighbour that shares a declaration's first or last line.
                bool standalone=node is MethodDeclarationSyntax && start==lines.GetLineFromPosition(start).Start &&
                    Text.AsSpan(end,Math.Max(0,lines.GetLineFromPosition(end-1).End-end)).Trim().IsEmpty;
                Members.Add(new(ns + ":" + owner, prefix + name.Label, name.Signature, node.RawKind,
                    TextSpan.FromBounds(start, end), Line(start), Line(end - 1), Members.Count,standalone,node));
            }
        }

        private int Line(int offset) => lines.GetLineFromPosition(offset).LineNumber + 1;
        private static bool IsComment(SyntaxTrivia item) => item.Kind() is SyntaxKind.SingleLineCommentTrivia or
            SyntaxKind.MultiLineCommentTrivia or SyntaxKind.SingleLineDocumentationCommentTrivia or SyntaxKind.MultiLineDocumentationCommentTrivia;
        private void Trivia(SyntaxTriviaList items)
        {
            // Preserve directives, disabled branches and all other non-style
            // trivia as exact text in their original order among code tokens.
            foreach (var item in items)
                if (item.Kind() is not (SyntaxKind.WhitespaceTrivia or SyntaxKind.EndOfLineTrivia))
                    Pieces.Add(new(item.FullSpan, item.Kind(), item.ToFullString(), IsComment(item)));
        }
        public TextSpan? Lines(int start, int length)
        {
            if (length < 0 || start < 1 || start - 1 > count - length) return null;
            int Offset(int i) => i >= count ? Text.Length : lines[i].Start;
            return TextSpan.FromBounds(Offset(start - 1), Offset(start - 1 + length));
        }

        public (int Start, int End, SyntaxKind Leading, SyntaxKind Trailing)? Slice(TextSpan span)
        {
            int LowerBound(int offset, out SyntaxKind boundary)
            {
                int low = 0, high = Pieces.Count;
                while (low < high)
                {
                    int middle = (low + high) >> 1;
                    if (Pieces[middle].Span.Start < offset) low = middle + 1;
                    else high = middle;
                }
                boundary = SyntaxKind.None;
                if (low == 0 || Pieces[low - 1].Span.End <= offset) return low;
                // Do not hide blank lines in raw strings or disabled code.
                // Comment edits can cut through trivia if both versions are
                // inside the same kind of comment at each patch boundary.
                if (!Pieces[low - 1].Comment) return -1;
                boundary = Pieces[low - 1].Kind;
                return low;
            }
            int start = LowerBound(span.Start, out var leading), end = LowerBound(span.End, out var trailing);
            if (start < 0 || end < 0) return null;
            return (leading == SyntaxKind.None ? start : start - 1, end, leading, trailing);
        }
    }

    internal static string MethodKey(MethodDeclarationSyntax method)
    {
        var name=Describe(method)!.Value;
        return Compact(method.ReturnType)+" "+name.Label+name.Signature;
    }
    private static string Compact(SyntaxNode node) => string.Concat(node.DescendantTokens().Select(t => t.Text));
    private static string TypeName(BaseTypeDeclarationSyntax node) => node.Identifier.Text +
        (node is TypeDeclarationSyntax { TypeParameterList: {} args } ? Compact(args) : "");
    private static string Parameters(BaseParameterListSyntax list) => "(" + string.Join(", ", list.Parameters.Select(p =>
        string.Concat(p.Modifiers.Select(m => m.Text + " ")) + (p.Type == null ? "" : Compact(p.Type)))) + ")";
    private static string Explicit(ExplicitInterfaceSpecifierSyntax? spec) => spec == null ? "" : Compact(spec);

    private static (string Label, string Signature)? Describe(MemberDeclarationSyntax member) => member switch
    {
        MethodDeclarationSyntax m => (Explicit(m.ExplicitInterfaceSpecifier) + m.Identifier.Text +
            (m.TypeParameterList == null ? "" : Compact(m.TypeParameterList)), Parameters(m.ParameterList)),
        ConstructorDeclarationSyntax c => ((c.Modifiers.Any(SyntaxKind.StaticKeyword) ? "static " : "") + c.Identifier.Text, Parameters(c.ParameterList)),
        DestructorDeclarationSyntax d => ("~" + d.Identifier.Text, "()"),
        OperatorDeclarationSyntax o => ("operator " + o.OperatorToken.Text, Parameters(o.ParameterList)),
        ConversionOperatorDeclarationSyntax o => (o.ImplicitOrExplicitKeyword.Text + " operator " + Compact(o.Type), Parameters(o.ParameterList)),
        PropertyDeclarationSyntax p => (Explicit(p.ExplicitInterfaceSpecifier) + p.Identifier.Text, ""),
        EventDeclarationSyntax e => (Explicit(e.ExplicitInterfaceSpecifier) + e.Identifier.Text, ""),
        IndexerDeclarationSyntax i => (Explicit(i.ExplicitInterfaceSpecifier) + "this", Parameters(i.ParameterList)),
        BaseFieldDeclarationSyntax f => (string.Join(", ", f.Declaration.Variables.Select(v => v.Identifier.Text)), ""),
        EnumMemberDeclarationSyntax e => (e.Identifier.Text, ""),
        DelegateDeclarationSyntax d => (d.Identifier.Text, Parameters(d.ParameterList)),
        _ => null
    };
}
