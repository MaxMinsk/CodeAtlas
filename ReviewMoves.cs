using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.Extensions.Caching.Memory;
using System.Runtime.CompilerServices;
using System.Text.RegularExpressions;

record MoveLocation(string Path,int Start,string[] Lines);
record MethodMove(MoveLocation Before,MoveLocation After);

// A review-wide lookup over patch text, never the repository index. No extra
// GitHub requests. The selected side must also agree with the full syntax tree.
sealed partial class ReviewMoves
{
    private const int Limit=2*1024*1024;
    private readonly MemoryCache cache=new(new MemoryCacheOptions { SizeLimit=16*1024*1024 });
    private readonly ConditionalWeakTable<object,object> batches=new();
    private sealed record Candidate(string Key,MoveLocation Site,bool Old,string[] Tokens);

    public MethodMove[] Find(ReviewSourcePair source,SemanticComparison? analysis,GitSource git,
        IReadOnlyList<ReviewFile>? files,CancellationToken token)
    {
        if (analysis is not {Parsed:true}) return [];
        string path=source.File.Path;
        var result=new List<MethodMove>();
        Dictionary<(string Path,int Start,bool Old),MethodMove>? index=null;
        int budget=256*1024;
        foreach (var m in analysis.Members)
        {
            token.ThrowIfCancellationRequested();
            if (!m.StandaloneMethod || budget<=0) continue;
            MethodMove move;
            if (m.Moved)
            {
                if (m.OldStart<1 || m.NewStart<1 || m.OldEnd>source.Before.Length || m.NewEnd>source.After.Length ||
                    m.OldEnd<m.OldStart || m.NewEnd<m.NewStart) continue;
                move=new(new(path,m.OldStart,source.Before[(m.OldStart-1)..m.OldEnd]),
                    new(path,m.NewStart,source.After[(m.NewStart-1)..m.NewEnd]));
            }
            else
            {
                if (m.Kind is not ("added" or "removed")) continue;
                bool old=m.Kind=="removed";
                int start=old?m.OldStart:m.NewStart, end=old?m.OldEnd:m.NewEnd;
                index??=Lookup(source,git,files,token);
                if (!index.TryGetValue((path,start,old),out var found)) continue;
                var side=old?found.Before:found.After;
                var lines=old?source.Before:source.After;
                if (end>lines.Length || end<start || start<1 ||
                    !lines.AsSpan(start-1,end-start+1).SequenceEqual(side.Lines)) continue;
                move=found;
            }
            budget-=move.Before.Lines.Sum(l=>l.Length+1)+move.After.Lines.Sum(l=>l.Length+1);
            if (budget>=0) result.Add(move);
        }
        return result.ToArray();
    }

    private Dictionary<(string,int,bool),MethodMove> Lookup(ReviewSourcePair source,GitSource git,
        IReadOnlyList<ReviewFile>? files,CancellationToken token)
    {
        // GitHub can change the base without changing the head. Key by the
        // verified response instance, without retaining the account or file list.
        if (files==null && source.BeforeSha==null) return [];
        object key=files==null ? (source.BeforeSha,source.AfterSha) : batches.GetOrCreateValue(files);
        if (cache.TryGetValue(key,out Dictionary<(string,int,bool),MethodMove>? hit) && hit!=null) return hit;
        var pairs=new Dictionary<(string,int,bool),MethodMove>();
        long size=1024;
        try
        {
            var patches=files==null ? CommitReview.MethodPatches(git,source.BeforeSha!,source.AfterSha,Limit) :
                files.Where(f=>f.Path.EndsWith(".cs",StringComparison.OrdinalIgnoreCase) && !f.Binary && !f.Truncated && f.Patch!=null)
                    .Select(f=>(f.Path,Patch:f.Patch!));
            var candidates=new List<Candidate>();
            int remaining=Limit,parses=2048;
            bool incomplete=false;
            foreach (var (path,patch) in patches)
            {
                token.ThrowIfCancellationRequested();
                if ((remaining-=patch.Length)<0) { incomplete=true; break; }
                foreach (var run in Runs(patch))
                {
                    token.ThrowIfCancellationRequested();
                    if (!run.Lines.Any(l=>l.Contains('('))) continue;
                    if (parses--==0 || candidates.Count>4000) { incomplete=true; break; }
                    Collect(path,run.Start,run.Old,run.Lines,candidates,token);
                }
                if (incomplete) break;
            }
            // A partial index could make an ambiguous signature appear unique.
            if (incomplete) candidates.Clear();
            foreach (var group in candidates.GroupBy(c=>c.Key))
            {
                token.ThrowIfCancellationRequested();
                if (group.Count()!=2) continue;
                var a=group.First();
                var b=group.Last();
                if (!a.Old) (a,b)=(b,a);
                if (!a.Old || b.Old || a.Site.Path==b.Site.Path || !Similar(a.Tokens,b.Tokens)) continue;
                var move=new MethodMove(a.Site,b.Site);
                pairs[(a.Site.Path,a.Site.Start,true)]=pairs[(b.Site.Path,b.Site.Start,false)]=move;
                size+=512+a.Site.Lines.Sum(s=>40L+s.Length*2)+b.Site.Lines.Sum(s=>40L+s.Length*2);
            }
        }
        catch (Exception e) when (e is IOException or InvalidOperationException)
        {
            // A failed optional range read must never suppress the file diff.
            return [];
        }
        cache.Set(key,pairs,new MemoryCacheEntryOptions().SetAbsoluteExpiration(TimeSpan.FromMinutes(5)).SetSize(size));
        return pairs;
    }

    // Require more than just equal signatures. For edits compare adjacent
    // token pairs with multiplicity, excluding punctuation-only boilerplate.
    private static bool Similar(string[] a,string[] b)
    {
        if (a.Length==0 || b.Length==0) return false;
        if (a.AsSpan().SequenceEqual(b)) return true;
        if (Math.Min(a.Length,b.Length)<3) return false;
        var counts=new Dictionary<(string,string),int>();
        for (int i=1;i<a.Length;i++)
        {
            var key=(a[i-1],a[i]);
            counts[key]=counts.GetValueOrDefault(key)+1;
        }
        int common=0;
        bool meaningful=false;
        for (int i=1;i<b.Length;i++)
        {
            var key=(b[i-1],b[i]);
            if (counts.GetValueOrDefault(key)<=0) continue;
            counts[key]--;
            common++;
            meaningful|=key.Item1.Any(char.IsLetterOrDigit) || key.Item2.Any(char.IsLetterOrDigit);
        }
        return meaningful && 4*common>=a.Length+b.Length-2;
    }

    // Parse complete declarations only. Wrapping also handles patch fragments
    // containing sibling methods with no surrounding class declaration.
    private static void Collect(string path,int start,bool old,string[] lines,List<Candidate> list,CancellationToken token)
    {
        var code="class __Patch {\n"+string.Join('\n',lines)+"\n}";
        var tree=CSharpSyntaxTree.ParseText(code,cancellationToken:token);
        var text=tree.GetText(token);
        if (text.Lines.Count!=lines.Length+2) return;
        foreach (var m in tree.GetRoot(token).DescendantNodes().OfType<MethodDeclarationSyntax>())
        {
            token.ThrowIfCancellationRequested();
            if (m.ContainsDiagnostics || m.ContainsDirectives || (m.Body==null && m.ExpressionBody==null)) continue;
            int begin=m.GetLeadingTrivia().FirstOrDefault(t=>t.IsKind(SyntaxKind.SingleLineCommentTrivia) ||
                t.IsKind(SyntaxKind.MultiLineCommentTrivia) || t.IsKind(SyntaxKind.SingleLineDocumentationCommentTrivia) ||
                t.IsKind(SyntaxKind.MultiLineDocumentationCommentTrivia)) is {RawKind:not 0} doc ? doc.FullSpan.Start : m.SpanStart;
            int first=text.Lines.GetLineFromPosition(begin).LineNumber-1;
            int last=text.Lines.GetLineFromPosition(m.Span.End-1).LineNumber-1;
            if (first<0 || last>=lines.Length || last<first ||
                !code.AsSpan(text.Lines[first+1].Start,begin-text.Lines[first+1].Start).Trim().IsEmpty ||
                !code.AsSpan(m.Span.End,text.Lines[last+1].End-m.Span.End).Trim().IsEmpty) continue;
            SyntaxNode body=(SyntaxNode?)m.Body??m.ExpressionBody!.Expression;
            var tokens=body.DescendantTokens().Where(t=>t.Kind() is not
                (SyntaxKind.OpenBraceToken or SyntaxKind.CloseBraceToken or SyntaxKind.SemicolonToken))
                .Select(t=>t.Text).ToArray();
            list.Add(new(SemanticComparer.MethodKey(m),new(path,start+first,lines[first..(last+1)]),old,tokens));
        }
    }

    [GeneratedRegex(@"^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@")]
    private static partial Regex Hunk();
    private static IEnumerable<(int Start,bool Old,string[] Lines)> Runs(string patch)
    {
        int a=0,b=0,start=0;
        bool active=false,old=false;
        var lines=new List<string>();
        foreach (string row in patch.Replace("\r\n","\n").Split('\n'))
        {
            if (row.StartsWith('\\')) continue;
            char marker=row.Length==0?' ':row[0];
            if (lines.Count>0 && marker!=(old?'-':'+'))
            {
                yield return (start,old,lines.ToArray());
                lines.Clear();
            }
            if (marker=='@')
            {
                var h=Hunk().Match(row);
                active=h.Success && int.TryParse(h.Groups[1].Value,out a) && int.TryParse(h.Groups[2].Value,out b);
                continue;
            }
            if (!active) continue;
            if (marker is '+' or '-')
            {
                old=marker=='-';
                int line=old?a++:b++;
                if (lines.Count==0) start=line;
                lines.Add(line==1?row[1..].TrimStart('\uFEFF'):row[1..]);
            }
            else { a++; b++; }
        }
        if (lines.Count>0) yield return (start,old,lines.ToArray());
    }
}
