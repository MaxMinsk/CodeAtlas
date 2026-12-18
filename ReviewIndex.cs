record ReviewHead(int Number,string Sha);

// One foreground branch and one additional revision in memory. Index builds
// run serially to avoid multiple simultaneous Roslyn heaps on large projects.
sealed class ReviewIndex
{
    private readonly GitSource git;
    private readonly Options options;
    private readonly IndexSession main;
    private readonly string address;
    private readonly SemaphoreSlim builds;
    private readonly SemaphoreSlim requests=new(1);
    private readonly CancellationToken stop;
    private readonly ReviewObjects? objects;
    private readonly object sync=new();
    private IndexSession? review;
    private long activeUntil;
    private bool building;
    private record Poll(string Source,DateTimeOffset? Checked,int? Open,string? Error);
    private Poll poll=new("",null,null,null);

    public ReviewIndex(GitSource git,Options options,IndexSession main,string address,SemaphoreSlim builds,
        string? origin,CancellationToken stop)
    {
        this.git=git;
        this.options=options;
        this.main=main;
        this.address=address;
        this.builds=builds;
        this.stop=stop;
        if (origin!=null && !options.NoCache && !options.Demo && !options.Offline)
        {
            objects=new ReviewObjects(git,SnapshotStore.CacheRoot(options),origin);
            git.ReviewObjectsPath=objects.ObjectsDirectory;
        }
    }

    public object? Monitor
    {
        get
        {
            lock (sync)
            {
                if (options.WatchPrs==0 && review==null) return null;
                var status=Volatile.Read(ref poll);
                return new {interval=options.WatchPrs,status.Source,status.Checked,status.Open,status.Error,
                    target=review?.Target,building,progress=review?.Percent,ready=review?.Current!=null,
                    failed=review?.Failure};
            }
        }
    }

    public IndexSession? Get(string sha)
    {
        lock (sync)
        {
            if (review?.Target!=sha) return null;
            activeUntil=Environment.TickCount64+60000;
            return review;
        }
    }

    public async Task Open(string id,int? number,CancellationToken token)
    {
        if (id==main.Sha) return;
        await requests.WaitAsync(token);
        try
        {
            lock (sync)
            {
                if (Get(id) is { Failure:null }) return;
                if (building) throw new ReviewException(409,"Another revision is indexing. Retry when it finishes.");
            }
            await EnsureObjects(id,number,token);
            lock (sync)
            {
                activeUntil=Environment.TickCount64+60000;
                var session=Begin(id,number);
                _=Task.Run(()=>Build(session));
            }
        }
        finally { requests.Release(); }
    }

    private async Task EnsureObjects(string id,int? number,CancellationToken token)
    {
        try { if (git.Resolve(id)==id) return; }
        catch (InvalidOperationException) { }
        if (number==null || objects==null)
            throw new ReviewException(404,"Revision not available locally. Missing PR objects require an online server with disk caching.");
        if (await objects.Fetch(number.Value,token)!=id)
            throw new ReviewException(409,"The PR head changed during fetch. Refresh the diff.");
    }

    private IndexSession Begin(string id,int? number)
    {
        building=true;
        string title=number.HasValue ? $"PR #{number}" : "Commit "+id[..8];
        return review=new IndexSession(git,options,id,title,address,true);
    }

    private async Task Build(IndexSession session)
    {
        try
        {
            await builds.WaitAsync(stop);
            try { session.Publish(session.Target,main.Current); }
            finally { builds.Release(); }
        }
        catch (OperationCanceledException) when (stop.IsCancellationRequested) { }
        catch (Exception e) when (e is not OutOfMemoryException)
        {
            session.Fail("Review indexing failed. The branch is still available.");
            Console.Error.WriteLine($"Review {session.Target[..8]} failed ({e.GetType().Name})");
        }
        finally { lock (sync) building=false; }
    }

    public async Task Watch(ReviewHub hub)
    {
        var warmed=new HashSet<string>();
        string? warmedBase=null;
        while (!stop.IsCancellationRequested)
        {
            if (main.Current is not {} branch)
            {
                await Task.Delay(1000,stop);
                continue;
            }
            try
            {
                var (heads,source)=await hub.OpenHeads(branch.Sha,stop);
                Volatile.Write(ref poll,new(source,DateTimeOffset.UtcNow,heads.Length,null));
                var recent=heads.Take(2).ToArray();
                if (warmedBase!=branch.Sha)
                {
                    warmed.Clear();
                    warmedBase=branch.Sha;
                }
                warmed.IntersectWith(recent.Select(h=>h.Sha));
                foreach (var head in recent.Reverse())
                {
                    if (warmed.Contains(head.Sha) || head.Sha==branch.Sha) continue;
                    if (!await requests.WaitAsync(0,stop)) break;
                    IndexSession session;
                    try
                    {
                        lock (sync)
                        {
                            if (building || Environment.TickCount64<activeUntil) break;
                        }
                        await EnsureObjects(head.Sha,head.Number,stop);
                        lock (sync)
                        {
                            if (Environment.TickCount64<activeUntil) break;
                            session=Begin(head.Sha,head.Number);
                        }
                    }
                    finally { requests.Release(); }
                    await Build(session);
                    if (session.Current!=null) warmed.Add(head.Sha);
                }
            }
            catch (OperationCanceledException) when (stop.IsCancellationRequested) { return; }
            catch (Exception e) when (e is not OutOfMemoryException)
            {
                string message=e is ReviewException re ? re.Message : "Unable to update PRs. Check GitHub access.";
                Volatile.Write(ref poll,poll with {Error=message});
                Console.Error.WriteLine("PR monitor: "+message);
            }
            await Task.Delay(TimeSpan.FromSeconds(options.WatchPrs),stop);
        }
    }
}
