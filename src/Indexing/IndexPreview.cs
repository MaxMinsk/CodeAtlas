using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using System.Collections.Concurrent;

// Only expose immutable Git objects and completed token rows. Symbol IDs and incoming
// usages remain private until the entire new graph has been atomically published.
sealed class IndexPreview
{
    private readonly GitSource git;
    private readonly Options options;
    private readonly UnityGraph? unity;
    public string Sha { get; }
    public Dictionary<string,string> Blobs { get; }
    public string[]? ChangedPaths { get; }
    public string? BaseSha { get; }
    public bool DocumentsOnly => Blobs.Count==0 || !options.Accepts(Blobs.Keys.First());
    public Revision[] History { get; }
    public IndexPreview(GitSource git,Options options,string sha,UnityGraph? unity,CodeIndex? basis=null)
    {
        this.git=git;
        this.options=options;
        this.unity=unity;
        Sha=sha;
        if(basis==null) Blobs=git.IndexBlobs(sha,options);
        else
        {
            Blobs=git.ReviewTree(basis,sha,options,out var paths);
            ChangedPaths=paths;
            BaseSha=basis.Sha;
        }
        History=git.History(sha,basis);
    }
    private readonly ConcurrentDictionary<string,SourceFile> scanned = new();
    public bool Scanned(string path) => scanned.ContainsKey(path);
    public void Complete(SourceFile file) => scanned.TryAdd(file.Path,file);

    public IEnumerable<Hit> Search(string q, string scope) => scope is "all" or "files"
        ? Blobs.Keys.Where(path=>path.Contains(q.Trim(),StringComparison.OrdinalIgnoreCase)).Take(100)
            .Select(path=>new Hit(path,1,1,"",Path.GetFileName(path),"File",null,0)) : [];

    public object Read(string path, List<Annotation> blame)
    {
        bool ready=scanned.TryGetValue(path,out var source);
        if (source==null)
        {
            var code=git.ReadBlobs(new() { [path]=Blobs[path] },options.MaxKiB).Single().Code;
            source=Lexical(path,code ?? "// Skipped binary, Git LFS or oversized file.");
        }
        var tokens=ready ? source.Tokens.Select(row=>row?.Select(piece=>piece with { Id=null }).ToArray()).ToArray()
            : source.Tokens;
        return new { path, assembly=unity?.Owner(path), source.Lines, source.Hints, tokens, blame,
            members=Array.Empty<object>(),pending=true,scanned=ready };
    }

    private SourceFile Lexical(string path, string code)
    {
        var file = new SourceFile(path,code.Split('\n'));
        var settings = unity?.ParseOptions(path) ?? new CSharpParseOptions(preprocessorSymbols:options.Defines);
        var tree = CSharpSyntaxTree.ParseText(code,settings,path);
        var root=tree.GetRoot();
        var rows=new List<Piece>?[file.Lines.Length];
        void Add(Microsoft.CodeAnalysis.Text.TextSpan span,string style)
        {
            var start=tree.GetLineSpan(span).StartLinePosition;
            int length=Math.Min(span.Length,file.Lines[start.Line].Length-start.Character);
            if (length>0) (rows[start.Line]??=[]).Add(new Piece(start.Character,length,style,null,false));
        }
        foreach (var token in root.DescendantTokens())
        {
            if (token.IsKeyword()) Add(token.Span,"kw");
            else if (token.IsKind(SyntaxKind.NumericLiteralToken)) Add(token.Span,"num");
            else if (token.IsKind(SyntaxKind.StringLiteralToken)) Add(token.Span,"str");
        }
        foreach (var comment in root.DescendantTrivia().Where(t=>t.IsKind(SyntaxKind.SingleLineCommentTrivia)))
            Add(comment.Span,"comment");
        for (int i=0;i<rows.Length;i++) file.Tokens[i]=rows[i]?.OrderBy(p=>p.Start).ToArray() ?? [];
        return file;
    }
}
