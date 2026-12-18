record ReviewHead(int Number,string Sha,GithubReviews? Provider=null);

// The primary branch is owned by the caller. Secondary revisions share a small
// pool, and all builds still take the same Roslyn build semaphore.
sealed class ReviewIndex
{
    private const long ActivityMs=60_000;
    private const long MiB=1024*1024;
    private readonly GitSource git;
    private readonly Options options;
    private readonly IndexSession main;
    private readonly string address;
    private readonly SemaphoreSlim builds;
    private readonly SemaphoreSlim requests=new(1);
    private readonly CancellationToken stop;
    private readonly ReviewObjects? objects;
    public ReviewFetchStatus? ObjectStatus => objects?.Status;
    public event Action? ObjectsChecked;
    private readonly object sync=new();
    private readonly Dictionary<string,Slot> pool=new(StringComparer.Ordinal);
    private long useOrder;
    private string? latest;
    private IndexSession? running;
    private sealed class Slot(IndexSession session)
    {
        public IndexSession Session=session;
        public long Used;
        public long ActiveUntil;
        public bool Pending=true;
        public Baseline? Basis;
    }
    private readonly record struct Baseline(string Sha,string? CacheIdentity);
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
                if (options.WatchPrs==0 && pool.Count==0) return null;
                var status=Volatile.Read(ref poll);
                var pending=pool.Values.FirstOrDefault(slot=>slot.Pending);
                var review=running ?? pending?.Session ?? (latest!=null ? pool.GetValueOrDefault(latest)?.Session : null);
                long now=Environment.TickCount64;
                return new {interval=options.WatchPrs,status.Source,status.Checked,status.Open,status.Error,
                    target=review?.Target,building=pending!=null,progress=review?.Percent,ready=review?.Current!=null,
                    retained=pool.Count,capacity=Capacity(),active=pool.Values.Count(slot=>slot.ActiveUntil>now),
                    failed=review?.Failure};
            }
        }
    }

    public IndexSession? Get(string sha)
    {
        lock (sync)
        {
            if (!pool.TryGetValue(sha,out var slot)) return null;
            Touch(slot);
            return slot.Session;
        }
    }

    public async Task Open(string id,int? number,CancellationToken token,string? preserve=null,GithubReviews? provider=null)
    {
        if (id==main.Sha) return;
        await requests.WaitAsync(token);
        try
        {
            lock (sync) if (AlreadyOpen(id)) return;
            await EnsureObjects(id,number,provider,token);
            lock (sync)
            {
                if (id==main.Sha || AlreadyOpen(id)) return;
                pool.Remove(id);
                if(preserve!=null && pool.ContainsKey(preserve) && Capacity()==1)
                    throw new ReviewException(409,"Memory is limited to one review. Use Open in code to switch revisions.");
                var slot=NewSlot(NewSession(id,number),true,preserve);
                if (slot==null) throw new ReviewException(409,"The review pool is indexing. Retry when a revision finishes.",retryable:true);
                _=Task.Run(()=>Build(slot));
            }
        }
        finally { requests.Release(); }
    }

    private async Task EnsureObjects(string id,int? number,GithubReviews? provider,CancellationToken token)
    {
        try { if (git.Resolve(id)==id) return; }
        catch (InvalidOperationException) { }
        if (number==null || objects==null)
            throw new ReviewException(404,"Revision not available locally. Missing PR objects require an online server with disk caching.");
        try { await objects.Fetch(number.Value,id,provider,token); }
        finally { ObjectsChecked?.Invoke(); }
    }

    private int Capacity()
    {
        long managed=GC.GetTotalMemory(false);
        long available=GC.GetGCMemoryInfo().TotalAvailableMemoryBytes;
        if (managed>=1536*MiB || (available>0 && managed>=Math.Max(256*MiB,available/2))) return 1;
        if (managed>=512*MiB || (available>0 && managed>=Math.Max(128*MiB,available/4)) ||
            main.Current?.Files.Count>=20_000) return 2;
        return 3;
    }

    private void Touch(Slot slot)
    {
        slot.ActiveUntil=Environment.TickCount64+ActivityMs;
        slot.Used=++useOrder;
    }

    private bool AlreadyOpen(string sha)
    {
        if (!pool.TryGetValue(sha,out var slot) || (!slot.Pending && slot.Session.Failure!=null)) return false;
        Touch(slot);
        return true;
    }

    private IndexSession NewSession(string id,int? number)
    {
        string title=number.HasValue ? $"PR #{number}" : "Commit "+id[..8];
        return new IndexSession(git,options,id,title,address,true);
    }

    private Slot? NewSlot(IndexSession session,bool foreground,string? preserve=null)
    {
        int remove=pool.Count-Capacity()+1;
        if (remove>0)
        {
            long now=Environment.TickCount64;
            var victims=pool.Values.Where(slot=>!slot.Pending && slot.Session.Target!=preserve && (foreground || slot.ActiveUntil<=now))
                .OrderByDescending(slot=>slot.Session.Failure!=null).ThenBy(slot=>slot.ActiveUntil>now).ThenBy(slot=>slot.Used)
                .Take(remove).ToArray();
            if (victims.Length!=remove) return null;
            foreach (var victim in victims) pool.Remove(victim.Session.Target);
        }
        var slot=new Slot(session) { Used=++useOrder };
        if (foreground) Touch(slot);
        pool.Add(session.Target,slot);
        latest=session.Target;
        return slot;
    }

    private async Task Build(Slot slot)
    {
        try { await builds.WaitAsync(stop); }
        catch (OperationCanceledException) when (stop.IsCancellationRequested)
        {
            lock (sync) slot.Pending=false;
            return;
        }
        try { Publish(slot,slot.Session,main.Current); }
        finally { builds.Release(); }
    }

    private void Publish(Slot slot,IndexSession session,CodeIndex? baseline)
    {
        lock (sync) running=session;
        try { session.Publish(session.Target,baseline); }
        catch (Exception e) when (e is not OutOfMemoryException)
        {
            session.Fail("Review indexing failed. The branch is still available.");
            Console.Error.WriteLine($"Review {session.Target[..8]} failed ({e.GetType().Name})");
        }
        finally
        {
            lock (sync)
            {
                if (session.Current!=null)
                {
                    slot.Session=session;
                    slot.Basis=baseline==null ? null : Identity(baseline);
                }
                slot.Pending=false;
                running=null;
            }
        }
    }

    private static Baseline Identity(CodeIndex index) => new(index.Sha,index.CacheIdentity);

    private bool CanWarm(CodeIndex branch)
    {
        long now=Environment.TickCount64;
        return ReferenceEquals(main.Current,branch) && !pool.Values.Any(slot=>slot.Pending || slot.ActiveUntil>now);
    }

    private async Task<bool> Warm(ReviewHead head,CodeIndex branch)
    {
        if (!await requests.WaitAsync(0,stop)) return false;
        try
        {
            lock (sync)
            {
                if (pool.GetValueOrDefault(head.Sha)?.Basis==Identity(branch)) return true;
                if (!CanWarm(branch)) return false;
            }
            await EnsureObjects(head.Sha,head.Number,head.Provider,stop);
        }
        finally { requests.Release(); }

        await builds.WaitAsync(stop);
        try
        {
            Slot? slot;
            IndexSession session;
            lock (sync)
            {
                if (!CanWarm(branch)) return false;
                session=NewSession(head.Sha,head.Number);
                slot=pool.GetValueOrDefault(head.Sha) ?? NewSlot(session,false);
                if (slot==null) return false;
                if (slot.Session.Current==null) slot.Session=session;
                slot.Pending=true;
                slot.Used=++useOrder;
                latest=head.Sha;
            }
            // Rebase the disk artifact against the same primary snapshot whose
            // refs were polled. The old ready session remains readable meanwhile.
            Publish(slot,session,branch);
            return session.Current!=null;
        }
        finally { builds.Release(); }
    }

    public async Task Watch(ReviewHub hub)
    {
        var warmed=new HashSet<string>();
        Baseline? warmedBase=null;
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
                var basis=Identity(branch);
                if (warmedBase!=basis)
                {
                    warmed.Clear();
                    warmedBase=basis;
                }
                warmed.IntersectWith(recent.Select(h=>h.Sha));
                foreach (var head in recent.Reverse())
                {
                    if (warmed.Contains(head.Sha) || head.Sha==branch.Sha) continue;
                    if (!await Warm(head,branch)) break;
                    warmed.Add(head.Sha);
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
