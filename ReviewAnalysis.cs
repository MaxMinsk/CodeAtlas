using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.CodeAnalysis.CSharp;

// Enrich the provider's original diff. Never synthesize a second set of review
// anchors: line comments and GitHub links must continue to use the same patch.
sealed class ReviewAnalysis(Options options)
{
    private readonly string folder=Path.Combine(SnapshotStore.CacheRoot(options),"review-comparisons");
    private const int Schema=2;
    private const int MaxEntry=4*1024*1024;
    private const long Budget=64L*1024*1024;
    private int writes;

    private readonly ReviewMoves moves=new();

    public object Analyze(ReviewSourcePair source,UnityGraph? graph,GitSource git,IReadOnlyList<ReviewFile>? files,CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        string path=source.File.Path;
        var blocks=source.Blocks;
        SemanticComparison? analysis=null;
        string cache="off";
        if (path.EndsWith(".cs",StringComparison.OrdinalIgnoreCase))
        {
            var parse=graph?.ParseOptions(path)??new CSharpParseOptions(preprocessorSymbols:options.Defines);
            string? key=null;
            if (!options.NoCache)
            {
                // Exact text and block boundaries matter even for equal commits
                // (e.g. GitHub and local Git can choose different hunk boundaries).
                var hash=SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(new {
                    Schema,path,source.Before,source.After,blocks,parse.LanguageVersion,parse.PreprocessorSymbolNames,
                    compiler=typeof(CSharpSyntaxTree).Module.ModuleVersionId
                }));
                key=Convert.ToHexStringLower(hash);
                analysis=Read(key,blocks.Length);
                cache=analysis==null?"miss":"hit";
            }
            if (analysis==null)
            {
                analysis=SemanticComparer.Compare(path,source.Before,source.After,parse,token,blocks);
                token.ThrowIfCancellationRequested();
                if (key!=null && !Write(key,analysis)) cache="unavailable";
            }
        }
        // All gaps were verified identical, so one side is enough for context.
        var removed=blocks.Where(b=>b.OldCount>0)
            .SelectMany(b=>new ArraySegment<string>(source.Before,b.OldStart-1,b.OldCount)).ToArray();
        return new {path,source.BeforeSha,source.AfterSha,source.After,removed,oldLength=source.Before.Length,
            analysis,blocks,cache,moves=moves.Find(source,analysis,git,files,token)};
    }

    private SemanticComparison? Read(string key,int count)
    {
        try
        {
            var entry=new FileInfo(Path.Combine(folder,key+".json"));
            if (!entry.Exists || entry.Length>MaxEntry || entry.LinkTarget!=null || entry.Directory?.LinkTarget!=null) return null;
            var data=JsonSerializer.Deserialize<SemanticComparison>(File.ReadAllBytes(entry.FullName));
            return data?.Members!=null && data.BlockKinds?.Length==count ? data : null;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or JsonException) { return null; }
    }

    private bool Write(string key,SemanticComparison result)
    {
        string tmp=Path.Combine(folder,Guid.NewGuid().ToString("N")+".tmp");
        try
        {
            var bytes=JsonSerializer.SerializeToUtf8Bytes(result);
            if (bytes.Length>MaxEntry) return false;
            var dir=Directory.CreateDirectory(folder);
            if (dir.LinkTarget!=null) return false;
            File.WriteAllBytes(tmp,bytes);
            File.Move(tmp,Path.Combine(folder,key+".json"),true);
            if (Interlocked.Increment(ref writes)%16==1)
            {
                long total=0;
                int count=0;
                foreach (var f in dir.EnumerateFiles("*.json").Where(f=>f.Name.Length==69 &&
                    f.Name.AsSpan(0,64).IndexOfAnyExcept("0123456789abcdef".AsSpan())<0).OrderByDescending(f=>f.LastWriteTimeUtc))
                    if ((total+=f.Length)>Budget || ++count>2048) f.Delete();
            }
            return true;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            try { File.Delete(tmp); } catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
            return false;
        }
    }
}
