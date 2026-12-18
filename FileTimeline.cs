using Microsoft.Extensions.Caching.Memory;

// Keep only the verified Git coordinates. A comparison can cross pages and
// scopes without accepting arbitrary SHA:path input or re-reading the PR.
sealed class FileTimeline(GitSource git,Options options,ReviewAnalysis analysis)
{
    private sealed record Entry(string Snapshot,string Sha,string? Parent,string Path,string? Previous,object? Account);
    private readonly MemoryCache entries=new(new MemoryCacheOptions { SizeLimit=8192 });

    public object Page(string snapshot,string tip,string? exclude,string path,int offset,
        CancellationToken token,object? account=null,IReadOnlySet<string>? members=null)
    {
        var versions=FileHistory.List(git,tip,exclude,path,offset,token,members);
        var items=versions.Take(CommitReview.PageSize).Select(v=>{
            var key=Guid.NewGuid();
            entries.Set(key,new Entry(snapshot,v.Sha,v.Parent,v.Path,v.PreviousPath,account),
                new MemoryCacheEntryOptions().SetSize(1).SetSlidingExpiration(TimeSpan.FromHours(1)));
            return new {key,v.Sha,v.Parent,v.Path,v.PreviousPath,v.Status,v.Author,v.Date,v.Message};
        }).ToArray();
        return new {items,more=versions.Length>items.Length,tip,branch=options.Ref};
    }

    public object Diff(string snapshot,Guid? from,Guid to,Func<object,bool> current,UnityGraph? graph,CancellationToken token)
    {
        Entry Version(Guid key)
        {
            if (!entries.TryGetValue(key,out Entry? item) || item==null || item.Snapshot!=snapshot ||
                item.Account!=null && !current(item.Account))
                throw new ReviewException(409,"This history has expired. Reopen file history to refresh it.");
            return item;
        }

        var right=Version(to);
        var left=from.HasValue ? Version(from.Value) : null;
        var before=left?.Sha??right.Parent;
        var oldPath=left?.Path??right.Previous??right.Path;
        var file=FileHistory.Compare(git,before,oldPath,right.Sha,right.Path);
        token.ThrowIfCancellationRequested();
        object? comparison=null;
        if (!file.Binary && !file.Truncated && file.Patch!=null && (file.Additions>0 || file.Deletions>0))
        {
            try
            {
                string[] after=file.Status=="removed" ? [] :
                    ReviewSources.Lines(ReviewSources.ReadText(git,right.Sha,right.Path,options.MaxKiB));
                var pair=ReviewSources.Reconstruct(file,after,before,right.Sha,options.MaxKiB,token);
                // Distant snapshots may differ by thousands of unrelated files.
                // Limit method move detection to this file, even for local Git.
                comparison=analysis.Analyze(pair,graph,git,[file],token);
            }
            catch (Exception e) when (e is ReviewException or KeyNotFoundException or InvalidOperationException or IOException)
            {
                // Keep the original Git patch for large or unsupported source text.
            }
        }
        return new {file,comparison,before,after=right.Sha};
    }
}
