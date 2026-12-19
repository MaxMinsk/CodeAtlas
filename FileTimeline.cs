using Microsoft.Extensions.Caching.Memory;
using System.Text.Json;

// Keep only the verified Git coordinates. A comparison can cross pages and
// scopes without accepting arbitrary SHA:path input or re-reading the PR.
sealed class FileTimeline(GitSource git,Options options,ReviewAnalysis analysis)
{
    private sealed record Entry(string Snapshot,string Sha,string? Parent,string Path,string? Previous,object? Account);
    private readonly MemoryCache entries=new(new MemoryCacheOptions { SizeLimit=8192 });
    private readonly MemoryCache pages=new(new MemoryCacheOptions { SizeLimit=4*1024*1024 });
    private readonly SemaphoreSlim readers=new(2);

    private object Register(string snapshot,FileVersion v,object? account)
    {
        var key=Guid.NewGuid();
        entries.Set(key,new Entry(snapshot,v.Sha,v.Parent,v.Path,v.PreviousPath,account),
            new MemoryCacheEntryOptions().SetSize(1).SetSlidingExpiration(TimeSpan.FromHours(1)));
        return new {key,v.Sha,v.Parent,v.Path,v.PreviousPath,v.Status,v.Author,v.Date,v.Message};
    }

    public object Page(string snapshot,string tip,string? exclude,string path,int offset,
        CancellationToken token,object? account=null,IReadOnlySet<string>? members=null)
    {
        var versions=FileHistory.List(git,tip,exclude,path,offset,token,members).ToArray();
        var items=versions.Take(CommitReview.PageSize).Select(v=>Register(snapshot,v,account)).ToArray();
        return new {items,more=versions.Length>items.Length,tip,branch=options.Ref};
    }

    // Local Code history must not queue behind GitHub requests. A rarely
    // edited file may have years of unrelated commits after its first hit.
    public IResult StreamPage(string sha,string path,int offset,CancellationToken client)
    {
        CommitReview.ValidatePath(path);
        ArgumentOutOfRangeException.ThrowIfNegative(offset);
        return Results.Stream(async output=>{
            async Task Send(object record)
            {
                byte[] line=JsonSerializer.SerializeToUtf8Bytes(record,JsonSerializerOptions.Web);
                await output.WriteAsync(line,client);
                await output.WriteAsync("\n"u8.ToArray(),client);
                await output.FlushAsync(client);
            }
            using var timeout=CancellationTokenSource.CreateLinkedTokenSource(client);
            timeout.CancelAfter(TimeSpan.FromSeconds(60));
            var token=timeout.Token;
            try
            {
                var key=(sha,path,offset);
                if (pages.TryGetValue(key,out FileVersion[]? cached)&&cached!=null)
                {
                    await Send(new {items=cached.Take(CommitReview.PageSize).Select(v=>Register(sha,v,null)),
                        more=cached.Length>CommitReview.PageSize});
                    return;
                }
                if(!await readers.WaitAsync(TimeSpan.FromSeconds(5),token))
                {
                    await Send(new {error="Other files are still loading. Retry file history."});
                    return;
                }
                try
                {
                    var page=new List<FileVersion>();
                    foreach(var v in FileHistory.List(git,sha,null,path,offset,token))
                    {
                        page.Add(v);
                        if (page.Count<=CommitReview.PageSize) await Send(new {item=Register(sha,v,null)});
                    }
                    token.ThrowIfCancellationRequested();
                    long size=128+2L*path.Length+page.Sum(v=>384+2L*(v.Path.Length+(v.PreviousPath?.Length??0)
                        +v.Message.Length+v.Author.Length+v.Date.Length));
                    pages.Set(key,page.ToArray(),new MemoryCacheEntryOptions().SetSize(size).SetAbsoluteExpiration(TimeSpan.FromMinutes(10)));
                    await Send(new {more=page.Count>CommitReview.PageSize});
                }
                finally {readers.Release();}
            }
            catch(Exception e) when (!client.IsCancellationRequested &&
                e is IOException or InvalidOperationException or OperationCanceledException or ReviewException)
            {
                await Send(new {error=token.IsCancellationRequested
                    ?"Git took too long reading earlier versions. Retry to continue."
                    :"Could not read file history. Check local Git objects and retry."});
            }
        },"application/x-ndjson");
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
