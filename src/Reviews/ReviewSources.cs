using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Extensions.Caching.Memory;

record ReviewSourcePair(string[] Before,string[] After,string? PreviousPath,string? BeforeSha,
    string AfterSha,ReviewFile File,SemanticBlock[] Blocks);

sealed partial class ReviewSources
{
    // One bounded cache per repository. Check PR membership before lookup and
    // include its verified patch because a base update can leave head unchanged.
    private readonly MemoryCache pairs=new(new MemoryCacheOptions { SizeLimit=32*1024*1024 });

    private ReviewSourcePair Remember(object key,ReviewSourcePair pair)
    {
        static long Size(string[] lines)=>lines.Sum(line=>32L+2L*line.Length);
        long size=1024+Size(pair.Before)+Size(pair.After)+48L*pair.Blocks.Length+
            2L*(pair.File.Path.Length+(pair.File.Patch?.Length??0));
        pairs.Set(key,pair,new MemoryCacheEntryOptions().SetSize(size).SetAbsoluteExpiration(TimeSpan.FromMinutes(5)));
        return pair;
    }

    public async Task<(ReviewSourcePair Pair,IReadOnlyList<ReviewFile>? Files)> Read(GitSource git,string sha,string path,string? id,
        int? number,string? head,GitPulls? local,GithubReviews? github,bool isOrigin,int maxKiB,CancellationToken token)
    {
        CommitReview.ValidatePath(path);
        token.ThrowIfCancellationRequested();
        if (number is {} n)
        {
            if (head==null) throw new ArgumentException("PR head required.");
            if (github!=null)
            {
                var (parent,file,files)=await github.SourceFile(n,head,id,path,token);
                Validate(file,maxKiB);
                string revision=id??head;
                var key=(github.ComparisonScope,revision,parent,file);
                if (pairs.TryGetValue(key,out ReviewSourcePair? cached) && cached!=null) return (cached,files);
                string[] after=[];
                if (file.Status!="removed")
                {
                    string? text=null;
                    if (isOrigin)
                    {
                        try { text=ReadText(git,revision,path,maxKiB); }
                        catch (Exception e) when (e is InvalidOperationException or IOException or KeyNotFoundException)
                        {
                            // The diff can open before the review object fetch finishes.
                            token.ThrowIfCancellationRequested();
                        }
                    }
                    after=Lines(text??await github.SourceText(revision,path,maxKiB,token));
                }
                return (Remember(key,Reconstruct(file,after,parent,revision,maxKiB,token)),files);
            }
            if (local==null) throw new ArgumentException("Select a review provider.");
            if (id==null)
            {
                var from=await local.ComparisonBase(sha,n,head,token);
                var key=(n,from,head,path);
                if (pairs.TryGetValue(key,out ReviewSourcePair? cached) && cached!=null) return (cached,null);
                return (Remember(key,ReadLocal(from,head,CommitReview.PatchBetween(git,from,head,path))),null);
            }
            sha=await local.VerifyCommit(sha,n,head,id,token);
        }

        if (id==null) throw new ArgumentException("Commit required.");
        var commitKey=(sha,id,path);
        if (pairs.TryGetValue(commitKey,out ReviewSourcePair? previous) && previous!=null) return (previous,null);
        var commit=CommitReview.PatchWithRange(git,sha,id,path);
        var pair=ReadLocal(commit.From,commit.To,commit.File);
        return (id==commit.To ? Remember(commitKey,pair) : pair,null);

        ReviewSourcePair ReadLocal(string? from,string to,ReviewFile file)
        {
            Validate(file,maxKiB);
            token.ThrowIfCancellationRequested();
            string[] before=from==null || file.Status=="added" ? [] :
                Lines(ReadText(git,from,file.PreviousPath??path,maxKiB));
            token.ThrowIfCancellationRequested();
            string[] after=file.Status=="removed" ? [] : Lines(ReadText(git,to,path,maxKiB));
            var result=Reconstruct(file,after,from,to,maxKiB,token);
            if (!before.AsSpan().SequenceEqual(result.Before)) throw Mismatch();
            return result;
        }
    }

    private static void Validate(ReviewFile file,int maxKiB)
    {
        if (file.Binary) throw new ReviewException(415,"Binary files have no source comparison.");
        if (file.Truncated) throw new ReviewException(409,"The patch is incomplete. Showing the original diff.");
        if (file.Patch?.Length>maxKiB*2048L+65536) throw TooLarge();
    }

    internal static string ReadText(GitSource git,string sha,string path,int maxKiB)
    {
        var (status,text)=git.ReviewText(sha,path,maxKiB);
        return status switch {
            200=>text!,
            404=>throw new KeyNotFoundException(),
            413=>throw TooLarge(),
            _=>throw new ReviewException(415,"The file is not supported text.")
        };
    }

    internal static string[] Lines(string text) => text.Length==0 ? [] :
        (text.EndsWith('\n') ? text[..^1] : text).Split('\n');

    // StreamReader consumes one leading BOM. Git's patch still contains it.
    private static string PatchLine(string text,int index) =>
        index==0 && text.StartsWith('\uFEFF') ? text[1..] : text;

    internal static ReviewException TooLarge() => new(413,"This file exceeds the comparison size limit.");
    private static ReviewException Mismatch() =>
        new(422,"This patch does not match the available source. Showing the original diff.");

    [GeneratedRegex(@"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@")]
    private static partial Regex Hunk();

    // GitHub's base.sha is the branch tip, not necessarily the left side of
    // Files changed. Reverse its verified patch against the immutable head.
    // This also works after merge and needs no fetch of the base repository.
    internal static ReviewSourcePair Reconstruct(ReviewFile file,string[] after,string? from,string to,
        int maxKiB,CancellationToken token)
    {
        var before=new List<string>(after.Length);
        var blocks=new List<SemanticBlock>();
        int next=0,removed=0,added=0,oldRemaining=0,newRemaining=0,minus=0,plus=0;
        bool started=false;
        void Flush()
        {
            if (minus+plus==0) return;
            blocks.Add(new(before.Count-minus+1,minus,next-plus+1,plus));
            minus=plus=0;
        }
        foreach (var row in Lines((file.Patch??"").Replace("\r\n","\n")))
        {
            token.ThrowIfCancellationRequested();
            if (row.StartsWith("@@",StringComparison.Ordinal))
            {
                Flush();
                var match=Hunk().Match(row);
                if (!match.Success || oldRemaining!=0 || newRemaining!=0) throw Mismatch();
                int Value(int i) => !match.Groups[i].Success ? 1 :
                    int.TryParse(match.Groups[i].Value,out int value) && value<=10_000_000 ? value : throw Mismatch();
                oldRemaining=Value(2);
                newRemaining=Value(4);
                int oldIndex=Value(1)-(oldRemaining==0?0:1);
                int newIndex=Value(3)-(newRemaining==0?0:1);
                if (newIndex<next || newIndex>after.Length || oldIndex-before.Count!=newIndex-next) throw Mismatch();
                while (next<newIndex) before.Add(after[next++]);
                started=true;
                continue;
            }
            // Local Git includes metadata before the first hunk and may
            // localize the marker for a missing final newline.
            if (!started || row.StartsWith('\\')) continue;
            if (row.Length==0 || row[0] is not (' ' or '+' or '-')) throw Mismatch();
            if (row[0]==' ') Flush();
            string text=row[1..];
            if (row[0]!='-')
            {
                if (newRemaining--<=0 || next>=after.Length ||
                    after[next]!=PatchLine(text,next)) throw Mismatch();
                next++;
            }
            if (row[0]!='+')
            {
                if (oldRemaining--<=0) throw Mismatch();
                before.Add(PatchLine(text,before.Count));
            }
            if (row[0]=='-') { removed++; minus++; }
            if (row[0]=='+') { added++; plus++; }
        }
        Flush();
        if (blocks.Count==0 || oldRemaining!=0 || newRemaining!=0 ||
            removed!=file.Deletions || added!=file.Additions) throw Mismatch();
        while (next<after.Length) before.Add(after[next++]);
        if (file.Status=="added" && before.Count!=0) throw Mismatch();
        if (before.Sum(s=>Encoding.UTF8.GetByteCount(s)+1L)>maxKiB*1024L+1) throw TooLarge();
        return new(before.ToArray(),after,file.PreviousPath,from,to,file,blocks.ToArray());
    }
}

internal sealed partial class GithubReviews
{
    internal object ComparisonScope { get; }=new();
    // Reuse only file lists already verified by this account, never patches
    // submitted by the browser. A refresh replaces the full list even when
    // only the base changed. Eviction simply re-runs the normal review checks.
    private sealed record SourceFiles(string Head,string? Parent,IReadOnlyList<ReviewFile> Files,PullDetails? Preview=null);
    private const long SourceBudget=16*1024*1024;
    private readonly MemoryCache sourceFiles=new(new MemoryCacheOptions { SizeLimit=SourceBudget });

    // The provider owns this cache. A new account gets a different cache and
    // DiffKey. A preview shares the verified patch array and expires with it.
    internal PullDetails? ReviewPreview(int number,string knownDiff)
    {
        if (!sourceFiles.TryGetValue((number,(string?)null),out SourceFiles? set)) return null;
        return set?.Preview is { } review && review.DiffKey==knownDiff ? review : null;
    }

    private void RememberSourceFiles(int number,string head,string? id,string? parent,IReadOnlyList<ReviewFile> files,
        PullDetails? preview=null)
    {
        long size=256+files.Sum(f=>128+2L*(f.Path.Length+(f.PreviousPath?.Length??0)+(f.Patch?.Length??0)));
        if (preview?.DiffKey==null) preview=null;
        if (preview!=null)
        {
            long extra=1024+2L*preview.Body.Length+preview.Comments.Sum(c=>512+2L*(c.Body.Length+c.Path.Length+c.Url.Length));
            if (size+extra<=SourceBudget) size+=extra;
            else preview=null; // Large discussions must not evict the verified source list.
        }
        sourceFiles.Set((number,id),new SourceFiles(head,parent,files,preview),new MemoryCacheEntryOptions()
            .SetSize(size).SetAbsoluteExpiration(TimeSpan.FromMinutes(5)));
    }

    internal async Task<(string? Parent,ReviewFile File,IReadOnlyList<ReviewFile> Files)> SourceFile(int number,string head,string? id,
        string path,CancellationToken token)
    {
        if (!IsSha(head) || id!=null && !IsSha(id)) throw new ArgumentException("Invalid review revision.");
        if (!sourceFiles.TryGetValue((number,id),out SourceFiles? set) || set==null || set.Head!=head)
        {
            if (id==null)
            {
                var pull=await Details(number,token);
                if (pull.HeadSha!=head) throw PullChanged();
                set=new(head,null,pull.Files);
            }
            else
            {
                var commit=await PullCommitDetails(number,head,id,token);
                set=new(head,commit.Parent,commit.Files);
            }
        }
        var file=set.Files.FirstOrDefault(f=>f.Path==path) ?? throw new KeyNotFoundException();
        return (set.Parent,file,set.Files);
    }

    internal async Task<string> SourceText(string sha,string path,int maxKiB,CancellationToken token)
    {
        var encoded=string.Join('/',path.Split('/').Select(Uri.EscapeDataString));
        var data=(await Request(repositoryPath+"/contents/"+encoded+"?ref="+sha,token)).Body;
        if (Text(data,"type")!="file" || Text(data,"path")!=path) throw new KeyNotFoundException();
        if (Number(data,"size")>maxKiB*1024L || Text(data,"encoding")!="base64") throw ReviewSources.TooLarge();
        try
        {
            byte[] bytes=Convert.FromBase64String(Text(data,"content"));
            if (bytes.Length!=Number(data,"size")) throw new ReviewException(502,"Incomplete GitHub file.");
            using var reader=new StreamReader(new MemoryStream(bytes),new UTF8Encoding(false,true),true);
            string text=reader.ReadToEnd().ReplaceLineEndings("\n");
            if (text.Contains('\0') || text.StartsWith("version https://git-lfs.github.com/spec/",StringComparison.Ordinal))
                throw new ReviewException(415,"Binary files and Git LFS pointers are unsupported.");
            return text;
        }
        catch (FormatException) { throw new ReviewException(502,"Incomplete GitHub file."); }
        catch (DecoderFallbackException) { throw new ReviewException(415,"Unsupported file encoding."); }
    }
}
