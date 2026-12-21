// Only the watcher publishes indexes. Fetch and the branch picker can wake
// it even for a static (--watch 0) project.
sealed class BranchUpdates(GitSource git, Options options, IndexSession main, DiagnosticReport diagnostics,
    Action wake, CancellationToken shutdown)
{
    private readonly SemaphoreSlim fetching=new(1,1);
    private readonly object selection=new();
    private string? exactRef;
    public (string Branch,string Ref) Selection()
    {
        lock(selection) return (options.Ref!,exactRef??options.Ref!);
    }

    public enum FetchResult { Success, Busy, Failure }
    public async Task<FetchResult> Fetch(bool manual,CancellationToken token)
    {
        if (!await fetching.WaitAsync(0,token)) return FetchResult.Busy;
        try
        {
            await git.FetchOrigin(token);
            main.ReportFetch(null);
            diagnostics.Record(DiagnosticReport.EventKind.FetchReady);
            if(manual) wake();
            return FetchResult.Success;
        }
        catch (Exception ex) when (!token.IsCancellationRequested && ex is not OutOfMemoryException)
        {
            main.ReportFetch(manual?"Fetch of origin did not complete.":"Automatic fetch of origin did not complete.");
            diagnostics.Record(DiagnosticReport.EventKind.FetchFailed,ex);
            return FetchResult.Failure;
        }
        finally { fetching.Release(); }
    }

    public void Map(WebApplication app,string serverId)
    {
        new CheckoutPull(git,options,main,fetching,wake,shutdown).Map(app,serverId);
        app.MapPost("/api/branches/fetch",async Task<IResult>(HttpRequest request)=>
        {
            if (!LocalSession.Valid(request,serverId)||options.Demo||options.Offline) return Results.StatusCode(403);
            var result=await Fetch(true,shutdown);
            if(result==FetchResult.Busy) return Results.Conflict(new {error="A fetch is already running."});
            if(result==FetchResult.Failure)
                return Results.Json(new {error="Fetch failed. Check origin, Git access and your network. Local branches are still available."},statusCode:502);
            return Results.Ok(new {lastFetchSuccess=main.LastFetchSuccess});
        });
        app.MapPost("/api/branches/default",IResult (HttpRequest request,string branch,bool remote,string id,string expected)=>
        {
            if (!LocalSession.Valid(request,serverId)||options.Demo) return Results.StatusCode(403);
            try
            {
                Branches.Resolve(git,branch,remote,id);
                // A short name shadowed by a tag or another local ref would
                // otherwise select a different revision after a desktop restart.
                if (branch.StartsWith('-')||git.Resolve(branch)!=id)
                    return Results.Conflict(new {error="Ambiguous branch name. Choose another branch."});
                lock(selection)
                {
                    if (expected!=options.Ref) return Results.Conflict(new {error="Default changed. Reopen Branches."});
                    exactRef=(remote?"refs/remotes/":"refs/heads/")+branch;
                    options.Ref=branch;
                }
                wake();
                return Results.Ok(new {branch});
            }
            catch (ReviewException e) {return Results.Json(new {error=e.Message},statusCode:e.Status);}
            catch (Exception e) when (e is IOException or InvalidOperationException)
            {return Results.Conflict(new {error="Could not verify the branch. Reload local refs."});}
        });
    }
}

// One current reader and at most one retired main graph. Polls renew the
// lease so a large Unity graph is released when its last tab disappears.
sealed class BranchReaders : IDisposable
{
    private readonly object sync=new();
    private readonly Timer expiry;
    private const int Lease=120_000;
    private IndexSession? pinned;
    private long lastRead;
    private IndexSession? latest;
    private long latestRead;

    public BranchReaders() => expiry=new Timer(_=>Expire(),null,Lease/2,Lease/2);
    private void Expire()
    {
        lock(sync)
        {
            long cutoff=Environment.TickCount64-Lease;
            if(lastRead<cutoff)pinned=null;
            if(latestRead<cutoff)latest=null;
        }
    }
    public IndexSession? Find(string sha)
    {
        lock(sync) return pinned?.Sha==sha?pinned:latest?.Sha==sha?latest:null;
    }
    public IndexSession Read(IndexSession main,string? sha)
    {
        lock(sync)
        {
            var (branch,data)=main.Published;
            if(latest!=null&&latest.Sha!=data?.Sha)
            {
                pinned=latest;
                lastRead=latestRead;
                latest=null;
            }
            if(sha!=null&&sha!=data?.Sha&&pinned?.Sha==sha)
            {
                lastRead=Environment.TickCount64;
                return pinned;
            }
            if(data!=null)
            {
                if(latest?.Sha!=data.Sha||latest.Branch!=branch)latest=main.ReadView(data,branch);
                latestRead=Environment.TickCount64;
            }
            return main;
        }
    }
    public void Dispose()=>expiry.Dispose();
}
