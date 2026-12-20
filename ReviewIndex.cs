record ReviewHead(int Number,string Sha,GithubReviews? Provider=null,int Priority=0);

// Small revision scheduler per repository. A preview only needs Git and runs ahead
// of the shared semantic build lock. A queue entry never consumes a ready slot.
// All mutable scheduler state is protected by sync. No Git or Roslyn under it.
sealed class ReviewIndex
{
    private const long ActivityMs=60_000;
    private const long MiB=1024*1024;
    private const int MaxPending=4;
    private readonly GitSource git;
    private readonly Options options;
    private readonly IndexSession main;
    private readonly string address;
    private readonly SemaphoreSlim builds;
    private readonly SemaphoreSlim requests=new(1);
    private readonly CancellationToken stop;
    private readonly ReviewObjects? objects;
    public ReviewFetchStatus? ObjectStatus => objects?.Status;
    internal (string Branch,string Sha) MainSnapshot
    {
        get
        {
            var (name,index)=main.Published;
            return (name,index?.Sha??main.Preview?.Sha??main.Target);
        }
    }
    public event Action? ObjectsChecked;
    private readonly object sync=new();
    private readonly Dictionary<string,Slot> pool=new(StringComparer.Ordinal);
    private long useOrder;
    private int enqueued,joined,memoryHits,cancelled,evicted;
    private Slot? preparing,running;
    private bool awaitingBuild,waitingForReader;
    private enum Phase { Waiting, Preparing, Prepared, Indexing, Done }
    private sealed class Slot(IndexSession session,CancellationToken stop)
    {
        public readonly IndexSession Session=session;
        public readonly CancellationTokenSource Cancel=CancellationTokenSource.CreateLinkedTokenSource(stop);
        public readonly TaskCompletionSource<bool> Finished=new(TaskCreationOptions.RunContinuationsAsynchronously);
        public Slot? Previous;
        public IndexSession Visible => Previous?.Session ?? Session;
        public string Sha=>Session.Target;
        public Phase State;
        public bool Pending=>State!=Phase.Done;
        public bool Background,Explicit,Detached;
        public string? Preserve,HistorySource;
        public int? Number;
        public readonly long QueuedAt=Environment.TickCount64;
        public long? PreviewAt,StartedAt;
        public long Used,Priority,ActiveUntil;
        public Baseline? Basis;
    }
    private readonly record struct Baseline(string Sha,string? CacheIdentity);
    private static Baseline Identity(CodeIndex index) => new(index.Sha,index.CacheIdentity);
    private record Poll(string Source,DateTimeOffset? Checked,int? Open,string? Error);
    private Poll poll=new("",null,null,null);

    // A page owns one speculative selection. Sequence numbers also protect
    // against a slow GitHub response reviving a selection after the user left.
    private record Selection(long Order,string? Sha,long Stamp);
    private readonly Dictionary<Guid,Selection> selections=[];
    private readonly Dictionary<int,long> recentlyViewed=[];
    private record Download(string Sha,bool Background,bool Explicit,CancellationTokenSource Cancel);
    private Download? fetching;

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

    private IEnumerable<Slot> Queue() => pool.Values
        .Where(s=>s.Pending && s!=running).OrderBy(s=>s.Background).ThenBy(s=>s.Detached)
        .ThenByDescending(s=>s.Priority);

    public sealed record MonitorItem(string Sha,int? Number,string State,int Position,double Progress);
    public sealed record MonitorState(int Interval,string Source,DateTimeOffset? Checked,int? Open,string? Error,
        string? Target,bool Building,double? Progress,bool Ready,int Retained,int Capacity,int Active,
        string? Failed,int Queued,string? Running,BuildSample? CurrentBuild,BuildSample? LastBuild,MonitorItem[] Items);

    public MonitorState? Monitor
    {
        get
        {
            lock (sync)
            {
                if (options.WatchPrs==0 && enqueued==0) return null;
                var status=Volatile.Read(ref poll);
                var queue=Queue().ToArray();
                var current=running is { } r && !r.Cancel.IsCancellationRequested ? r : null;
                var review=current ?? queue.FirstOrDefault() ?? pool.Values.MaxBy(s=>s.Priority);
                long now=Environment.TickCount64;
                var items=pool.Values.Select(s=>new MonitorItem(s.Sha,s.Number,
                    s.Visible.Current!=null?"ready":s.Session.Failure!=null?"failed":
                    s==current?"indexing":s==preparing?"preparing":"queued",
                    Array.IndexOf(queue,s)+1,s.Visible.Percent)).ToArray();
                return new(options.WatchPrs,status.Source,status.Checked,status.Open,status.Error,
                    Target:review?.Sha,Building:current!=null||queue.Length>0,Progress:review?.Session.Percent,
                    Ready:review?.Session.Current!=null,Retained:pool.Values.Count(s=>!s.Pending||s.Previous!=null),
                    Capacity:Capacity(),Active:pool.Values.Count(s=>s.ActiveUntil>now),
                    Failed:review?.Session.Failure,Queued:queue.Length,Running:current?.Sha,
                    CurrentBuild:current==null?null:Sample(current),LastBuild:lastBuild,Items:items);
            }
        }
    }

    // Detached telemetry only. A completed run must not retain a reference
    // to an evicted index, the identifier of a revision, or the client's key.
    public record BuildSample(string Mode,bool Background,bool Overlay,long ElapsedMs,long? PreviewMs,long? QueuedMs,
        int? ChangedFiles,int? Rebuilt,int? Reused,int? ContextAssemblies,int? ApiReused,int? ReusedFilesInAssembly,object? Timings,
        string? FullReason,int? ChangedAsmdefs,int? ChangedAsmrefs,int? ChangedConfigPaths,
        int Stage,string StageLabel,int Done,int Total,bool Partial);
    public record QueueSample(int Queued,int Enqueued,int Joined,int MemoryHits,int Cancelled,int Evicted,
        BuildSample? CurrentBuild,BuildSample? LastBuild);
    private BuildSample? lastBuild;
    private static BuildSample Sample(Slot slot)
    {
        var index=slot.Session.Current;
        var update=index?.Incremental;
        var stage=slot.Session.ProgressStage;
        var changes=slot.Session.Changes;
        var reason=slot.Session.FullReason;
        bool partial=slot.Session.Partial || update?.Mode=="partial";
        string mode=update?.Mode switch {
            "full"=>"full","partial"=>"partial","hit"=>"hit","unchanged"=>"unchanged",
            _ when slot.Session.Failure!=null=>"failed",
            _ when slot.Session.DiskStatus.State=="hit"=>"hit",
            _ when reason!=null=>"full",
            _ when partial=>"partial",
            _ when index==null=>"pending",
            _=>"full"
        };
        return new(mode,slot.Background,index?.IsOverlay==true,Environment.TickCount64-slot.QueuedAt,
            slot.PreviewAt-slot.QueuedAt,slot.StartedAt-slot.QueuedAt,
            changes?.ChangedFiles??(partial?update?.ChangedFiles:null),update?.Rebuilt,
            update?.Reused,update?.ContextAssemblies,update?.ApiReused,update?.ReusedFilesInAssembly,slot.Session.Timings,
            reason,changes?.ChangedAsmdefs,changes?.ChangedAsmrefs,changes?.ChangedConfigPaths,
            stage.Number,stage.Label,stage.Done,stage.Total,partial);
    }

    public QueueSample Statistics
    {
        get
        {
            lock(sync)
            {
                var current=running is {} r && !r.Cancel.IsCancellationRequested ? r : Queue().FirstOrDefault();
                return new(Queue().Count(),enqueued,joined,memoryHits,cancelled,evicted,
                    current==null?null:Sample(current),lastBuild);
            }
        }
    }

    public IndexSession? Get(string sha)
    {
        lock (sync)
        {
            if (!pool.TryGetValue(sha,out var slot)) return null;
            Touch(slot);
            return slot.Visible;
        }
    }

    private void Touch(Slot slot)
    {
        // A ready review can be reopened directly via /status, without Open.
        if (!slot.Pending) slot.Detached=false;
        slot.ActiveUntil=Environment.TickCount64+ActivityMs;
        slot.Used=++useOrder;
    }

    private static ReviewException Superseded()=>new(410,"The review selection changed.");
    private void VerifySelection(Guid? client,long? order,string id)
    {
        if (client is {} key && (!selections.TryGetValue(key,out var selected) ||
            selected.Order!=order || selected.Sha!=id)) throw Superseded();
    }

    // A release may reach the server before the corresponding open. Keep a
    // bounded set of watermarks, even after a preview has been cancelled.
    private void Select(Guid client,long order,string? id)
    {
        var old=selections.GetValueOrDefault(client);
        if (old==null && selections.Count>=128)
            selections.Remove(selections.MinBy(pair=>pair.Value.Stamp).Key);
        selections[client]=new(order,id,++useOrder);
        if (old?.Sha is not {} previous || previous==id || selections.Values.Any(x=>x.Sha==previous)) return;
        if (fetching is {Explicit:false} download && download.Sha==previous) download.Cancel.Cancel();
        if (!pool.TryGetValue(previous,out var stale) || stale.Explicit) return;
        stale.ActiveUntil=0;
        if (!stale.Pending)
        {
            Schedule();
            return;
        }
        // Leaving a PR releases the viewer, not the work already admitted for
        // its SHA. Keep the same session through preview, Roslyn and disk save.
        // Background polling is separate: it may still yield to any user open.
        if (stale.Number.HasValue)
        {
            stale.Detached=true;
            Schedule();
        }
        else Abandon(stale);
    }

    public void Release(Guid client,long order,string id)
    {
        lock (sync)
        {
            if (selections.TryGetValue(client,out var old) &&
                (old.Order>order || old.Order==order && old.Sha!=id)) return;
            Select(client,order,null);
        }
    }

    // This relation was proved by CommitReview.Resolve for two exact SHA
    // values. Moving branch names and PR heads must always be revalidated.
    public bool HistoryVerified(string sha,string id)
    {
        lock(sync) return pool.TryGetValue(id,out var slot) && slot.HistorySource==sha &&
            slot.Session.Current!=null;
    }

    private bool Reuse(string id,int? number,string? preserve,bool explicitOpen,string? historySource)
    {
        if (id==main.Sha) return true;
        if (!pool.TryGetValue(id,out var slot)) return false;
        if (!slot.Pending && slot.Session.Failure!=null)
        {
            pool.Remove(id);
            return false;
        }
        Touch(slot);
        if(slot.Pending) joined++;
        else memoryHits++;
        slot.Priority=slot.Used;
        slot.Background=false;
        slot.Detached=false;
        slot.Number=number??slot.Number;
        slot.Explicit|=explicitOpen;
        slot.Preserve=preserve;
        if(historySource!=null) slot.HistorySource=historySource;
        if (slot.Pending) Schedule();
        return true;
    }

    public async Task Open(string id,int? number,CancellationToken token,string? preserve=null,
        GithubReviews? provider=null,Guid? client=null,long? order=null,string? historySource=null,string? pullHead=null)
    {
        bool explicitOpen=preserve==null || client==null;
        // Earlier commits use the PR ref for fetching, but indexing one must
        // not mark the PR head as ready or keep the speculative history job.
        int? headNumber=pullHead==null || id==pullHead ? number : null;
        lock(sync)
        {
            if(number is int pr)
            {
                recentlyViewed[pr]=++useOrder;
                if(recentlyViewed.Count>32) recentlyViewed.Remove(recentlyViewed.MinBy(p=>p.Value).Key);
            }
            if (client is {} page && order is {} seq)
            {
                if (selections.TryGetValue(page,out var old) &&
                    (old.Order>seq || old.Order==seq && old.Sha!=id)) throw Superseded();
                Select(page,seq,id);
            }
            if (fetching is {Background:true} background && background.Sha!=id) background.Cancel.Cancel();
            foreach (var job in pool.Values.Where(s=>s.Pending && s.Background && s.Sha!=id).ToArray())
                Abandon(job);
            if (Reuse(id,headNumber,preserve,explicitOpen,historySource)) return;
            // Commit/branch lookup already verified that the object is local.
            // Don't block it behind a network fetch for an unrelated PR.
            if (number==null)
            {
                var slot=Enqueue(id,null,false);
                slot.Explicit=explicitOpen;
                slot.Preserve=preserve;
                slot.HistorySource=historySource;
                return;
            }
        }
        await requests.WaitAsync(token);
        try
        {
            using var cancel=CancellationTokenSource.CreateLinkedTokenSource(stop,token);
            lock(sync)
            {
                VerifySelection(client,order,id);
                if (Reuse(id,headNumber,preserve,explicitOpen,historySource)) return;
                fetching=new(id,false,explicitOpen,cancel);
            }
            bool fetched;
            try { fetched=await EnsureObjects(id,number,provider,cancel.Token,pullHead); }
            catch (OperationCanceledException) when (!token.IsCancellationRequested && !stop.IsCancellationRequested)
            { throw Superseded(); }
            finally { lock(sync) fetching=null; }
            lock(sync)
            {
                VerifySelection(client,order,id);
                if (Reuse(id,headNumber,preserve,explicitOpen,historySource)) return;
                var slot=Enqueue(id,headNumber,false);
                slot.Session.FetchedObjects=fetched;
                slot.Explicit=explicitOpen;
                slot.Preserve=preserve;
            }
        }
        finally { requests.Release(); }
    }

    // History needs the same verified Git objects as Open in code, but no
    // review slot, preview, or semantic indexing job.
    internal async Task EnsureHistoryObjects(string head,int number,GithubReviews provider,CancellationToken token)
    {
        using var cancel=CancellationTokenSource.CreateLinkedTokenSource(token,stop);
        await requests.WaitAsync(cancel.Token);
        try { await EnsureObjects(head,number,provider,cancel.Token); }
        finally { requests.Release(); }
    }

    private async Task<bool> EnsureObjects(string id,int? number,GithubReviews? provider,CancellationToken token,string? pullHead=null)
    {
        try { if (git.Resolve(id)==id) return false; }
        catch (InvalidOperationException) { }
        if (number==null || objects==null)
            throw new ReviewException(404,"Revision not available locally. Missing PR objects require an online server with disk caching.");
        try
        {
            await objects.Fetch(number.Value,pullHead??id,provider,token);
            if (pullHead!=null && id!=pullHead) CommitReview.Resolve(git,pullHead,id);
            return true;
        }
        finally { ObjectsChecked?.Invoke(); }
    }

    // A memory-constrained host can lower, never raise, the automatic limit.
    private readonly int capacityLimit=Environment.GetEnvironmentVariable("CODEATLAS_REVIEW_CAPACITY") switch
    {
        "1"=>1, "2"=>2, _=>3
    };
    private int Capacity() => Math.Min(capacityLimit,AutomaticCapacity());
    private int AutomaticCapacity()
    {
        long managed=GC.GetTotalMemory(false);
        long available=GC.GetGCMemoryInfo().TotalAvailableMemoryBytes;
        if (available>0 && managed>=Math.Max(256*MiB,available/2)) return 1;
        var basis=main.Current;
        if (basis!=null && pool.Values.Any(s=>s.Session.Current?.IsOverlay==true) &&
            pool.Values.All(s=>s.Pending || s.Session.Current is { IsOverlay:true } && s.Basis==Identity(basis))) return 3;
        if (managed>=1536*MiB) return 1;
        if (managed>=512*MiB || (available>0 && managed>=Math.Max(128*MiB,available/4)) ||
            basis?.Files.Count>=20_000) return 2;
        return 3;
    }

    private void Trim(int reserve=0)
    {
        long now=Environment.TickCount64;
        int capacity=Capacity();
        var ready=pool.Values.Where(s=>!s.Pending).ToArray();
        // One extra protected source is allowed while viewing a diff from a
        // previous revision. Evicting it would invalidate the review itself.
        var source=pool.Values.MaxBy(s=>s.Priority)?.Preserve;
        var drop=ready.OrderBy(s=>s.Sha==source).ThenBy(s=>s.Session.Failure==null)
            .ThenBy(s=>!s.Detached && s.ActiveUntil>now).ThenBy(s=>s.Used);
        if (source!=null && ready.Any(s=>s.Sha==source)) capacity=Math.Max(2,capacity);
        foreach (var slot in drop.Take(Math.Max(0,ready.Length+reserve-capacity)))
        {
            pool.Remove(slot.Sha);
            evicted++;
        }
    }

    private Slot Enqueue(string id,int? number,bool background)
    {
        var pending=pool.Values.Where(s=>s.Pending).ToArray();
        if (pending.Length>=MaxPending)
            Abandon(pending.Where(s=>s!=running).OrderByDescending(s=>s.Detached)
                .ThenBy(s=>s.Explicit).ThenBy(s=>s.Priority).First());
        var title=number.HasValue ? $"PR #{number}" : "Commit "+id[..8];
        var slot=new Slot(new IndexSession(git,options,id,title,address,true),stop) {
            Previous=pool.GetValueOrDefault(id),Priority=++useOrder,Background=background,Number=number
        };
        slot.Used=slot.Priority;
        if (!background) Touch(slot);
        pool[id]=slot;
        enqueued++;
        Schedule();
        return slot;
    }

    private void Abandon(Slot slot)
    {
        if (slot.Previous is {} previous) pool[slot.Sha]=previous;
        else pool.Remove(slot.Sha);
        cancelled++;
        slot.Cancel.Cancel();
        if (slot!=preparing && slot!=running) slot.Cancel.Dispose();
        slot.Finished.TrySetResult(false);
        Schedule();
    }

    // A detached job keeps its preview and queue entry without reserving
    // the build lock or evicting the last active review. Release wakes the
    // queue immediately. The timer covers tabs closed without a release.
    private bool WaitForReader(Slot next)
    {
        if (!next.Detached && !next.Background) return false;
        long now=Environment.TickCount64;
        var readers=pool.Values.Where(s=>!s.Pending && !s.Detached && s.Session.Current!=null &&
            s.ActiveUntil>now).ToArray();
        if (readers.Length<Capacity()) return false;
        if (!waitingForReader)
        {
            waitingForReader=true;
            _=ResumeAfterLease(readers.Min(s=>s.ActiveUntil)-now);
        }
        return true;
    }

    private async Task ResumeAfterLease(long delay)
    {
        try { await Task.Delay(TimeSpan.FromMilliseconds(delay),stop); }
        catch (OperationCanceledException) when (stop.IsCancellationRequested) { return; }
        lock (sync)
        {
            waitingForReader=false;
            Schedule();
        }
    }

    // Only one preview reader and one builder per repository. Choose the
    // newest request again *after* waiting for the branch build to finish.
    private void Schedule()
    {
        if (stop.IsCancellationRequested) return;
        var queue=Queue().ToArray();
        if (preparing==null && queue.FirstOrDefault(s=>s.State==Phase.Waiting) is {} first)
        {
            preparing=first;
            first.State=Phase.Preparing;
            _=Task.Run(()=>Prepare(first));
        }
        if (running==null && !awaitingBuild && queue.FirstOrDefault() is {State:Phase.Prepared} next &&
            !WaitForReader(next))
        {
            awaitingBuild=true;
            _=Task.Run(Build);
        }
    }

    private void Prepare(Slot slot)
    {
        try { slot.Session.PreparePreview(main.Current,slot.Cancel.Token); }
        catch (OperationCanceledException) when (slot.Cancel.IsCancellationRequested) {}
        catch (Exception e) when (e is not OutOfMemoryException)
        {
            slot.Session.Fail("Could not prepare the review preview.");
            Console.Error.WriteLine($"Review preview {slot.Sha[..8]} failed ({e.GetType().Name})");
        }
        lock(sync)
        {
            preparing=null;
            if (slot.Cancel.IsCancellationRequested || slot.Session.Failure!=null) Finish(slot,null);
            else
            {
                slot.PreviewAt=Environment.TickCount64;
                slot.State=Phase.Prepared;
            }
            Schedule();
        }
    }

    private async Task Build()
    {
        try { await builds.WaitAsync(stop); }
        catch (OperationCanceledException) when (stop.IsCancellationRequested) { return; }
        try
        {
            Slot slot;
            lock(sync)
            {
                awaitingBuild=false;
                if (Queue().FirstOrDefault() is not {State:Phase.Prepared} next || WaitForReader(next)) return;
                slot=running=next;
                slot.State=Phase.Indexing;
                slot.StartedAt=Environment.TickCount64;
                // Under memory pressure release old full snapshots before
                // Roslyn allocates the next one, preserving the source tab.
                if (Capacity()==1 && slot.Previous==null) Trim(reserve:1);
            }
            var basis=main.Current;
            try { slot.Session.Publish(slot.Sha,basis,slot.Cancel.Token); }
            catch (OperationCanceledException) when (slot.Cancel.IsCancellationRequested) {}
            catch (Exception e) when (e is not OutOfMemoryException)
            {
                slot.Session.Fail("Review indexing failed. The branch is still available.");
                Console.Error.WriteLine($"Review {slot.Sha[..8]} failed ({e.GetType().Name})");
            }
            lock(sync)
            {
                running=null;
                Finish(slot,basis);
                Schedule();
            }
        }
        finally { builds.Release(); }
    }

    private void Finish(Slot slot,CodeIndex? basis)
    {
        bool published=!slot.Cancel.IsCancellationRequested && slot.Session.Current!=null;
        slot.Cancel.Dispose();
        slot.State=Phase.Done;
        if (pool.GetValueOrDefault(slot.Sha)==slot)
        {
            lastBuild=Sample(slot);
            if (published && basis!=null) slot.Basis=Identity(basis);
            if (!published && slot.Previous is {} previous) pool[slot.Sha]=previous;
            slot.Previous=null;
            Trim();
        }
        slot.Finished.TrySetResult(published);
    }

    private bool CanWarm(CodeIndex branch)
    {
        long now=Environment.TickCount64;
        return ReferenceEquals(main.Current,branch) && !pool.Values.Any(slot=>slot.Pending || slot.ActiveUntil>now);
    }

    private async Task<bool> Warm(ReviewHead head,CodeIndex branch)
    {
        if (!await requests.WaitAsync(0,stop)) return false;
        Slot slot;
        try
        {
            using var cancel=CancellationTokenSource.CreateLinkedTokenSource(stop);
            lock (sync)
            {
                if (pool.GetValueOrDefault(head.Sha)?.Basis==Identity(branch)) return true;
                if (!CanWarm(branch)) return false;
                fetching=new(head.Sha,true,false,cancel);
            }
            bool fetched;
            try { fetched=await EnsureObjects(head.Sha,head.Number,head.Provider,cancel.Token); }
            catch (OperationCanceledException) when (!stop.IsCancellationRequested) { return false; }
            finally { lock(sync) fetching=null; }
            lock (sync)
            {
                if (!CanWarm(branch) || cancel.IsCancellationRequested) return false;
                slot=Enqueue(head.Sha,head.Number,true);
                slot.Session.FetchedObjects=fetched;
            }
        }
        finally { requests.Release(); }
        return await slot.Finished.Task.WaitAsync(stop);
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
                ReviewHead[] recent;
                lock(sync)
                    recent=heads.OrderByDescending(h=>h.Priority)
                        .ThenByDescending(h=>recentlyViewed.GetValueOrDefault(h.Number)).Take(2).ToArray();
                var basis=Identity(branch);
                if (warmedBase!=basis)
                {
                    warmed.Clear();
                    warmedBase=basis;
                }
                warmed.IntersectWith(recent.Select(h=>h.Sha));
                foreach (var head in recent)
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
