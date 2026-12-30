using System.Diagnostics;

// Publication is atomic per snapshot. Branch and review builds share the same
// code path, while their progress, preview and error state remain independent.
sealed class IndexSession(GitSource git, Options options, string initial, string branch, string address, bool review=false)
{
    // A requested default can change before its build starts. Keep the label
    // and the published index together even if that build fails.
    private sealed record Publication(string Branch, CodeIndex? Index);
    private Publication publication=new(branch,null);
    internal (string Branch,CodeIndex? Index) Published
    {
        get
        {
            var value=Volatile.Read(ref publication);
            return (value.Branch,value.Index);
        }
    }
    public CodeIndex? Current => Volatile.Read(ref publication).Index;
    public IndexPreview? Preview => Volatile.Read(ref browsing);
    public string? Sha => Current?.Sha ?? Preview?.Sha;
    public string Target => Volatile.Read(ref target);
    public string? Failure => Volatile.Read(ref failed);
    public bool Busy => elapsed.IsRunning;
    // Publish only phase boundaries. A diagnostic capture during a long
    // compilation samples the active phase without retaining the compilation.
    private sealed record Clock(GitSource.BlobReads Reads,long Graph=-1,long Cache=-1,long Build=-1,
        long Declarations=-1,long References=-1,long FirstSemanticFile=-1,long Saving=-1,long Saved=-1)
    {
        public object Sample(long now,bool fetchedObjects)
        {
            long saveCacheMs=Saving<0?0:(Saved<0?now:Saved)-Saving;
            long finish=now-saveCacheMs;
            long references=References<0?finish:References;
            long declarations=Declarations<0?references:Declarations;
            long build=Build<0?declarations:Build;
            long cache=Cache<0?build:Cache;
            long graph=Graph<0?cache:Graph;
            return new { elapsedMs=now,graphMs=graph, readCacheMs=build-cache,prepareMs=cache-graph+declarations-build,
                declarationsMs=references-declarations,referencesMs=finish-references,saveCacheMs,
                firstSemanticFileMs=FirstSemanticFile<0?(long?)null:FirstSemanticFile,
                Reads.SourceFiles,Reads.OtherObjects,localBytes=Reads.Bytes,fetchedObjects };
        }
    }
    private volatile Clock? clock;
    private object? retainedTimings;
    public object? Timings => retainedTimings??clock?.Sample(elapsed.ElapsedMilliseconds,FetchedObjects);
    public sealed record ChangeCounts(int ChangedFiles,int ChangedAsmdefs,int ChangedAsmrefs,int ChangedConfigPaths);
    private volatile ChangeCounts? changes;
    public ChangeCounts? Changes => changes;
    private volatile string? fullReason;
    public string? FullReason => fullReason;
    private volatile bool partial;
    public bool Partial => partial;
    public bool FetchedObjects { get; set; }
    public Stage ProgressStage => Volatile.Read(ref stage);
    private UnityHealth? unityHealth;
    public UnityHealth? UnityStatus => Volatile.Read(ref unityHealth);
    public ErrorGroup[] ErrorGroups => ProgressStage.Number==3 && Current is {} data
        ? data.Diagnostics : Volatile.Read(ref diagnostics).Snapshot();
    public CacheStatus DiskStatus => Volatile.Read(ref disk);
    public long PeakMiB => Volatile.Read(ref peak);
    public bool FetchFailed => Volatile.Read(ref fetch).Error!=null;
    public DateTimeOffset? FetchTime => Volatile.Read(ref fetch).At;
    public double Percent => ProgressStage.Overall(options.TextOnly || Preview?.DocumentsOnly==true || Current?.DocumentsOnly==true);
    public void Fail(string? message)
    {
        elapsed.Stop();
        Volatile.Write(ref failed,message);
    }
    public void ReportFetch(string? error)
    {
        var now=DateTimeOffset.UtcNow;
        Volatile.Write(ref fetch,new(now,error,error==null?now:Volatile.Read(ref fetch).LastSuccess));
    }
    public DateTimeOffset? LastFetchSuccess => Volatile.Read(ref fetch).LastSuccess;
    public string Branch => Volatile.Read(ref publication).Branch;
    public void Rename(string name)
    {
        if (name!=Branch) Volatile.Write(ref publication,new(name,Current));
    }

    // Share the immutable graph, never copy or re-index it. Keep the metadata
    // of the completed version while the watcher builds its replacement.
    internal IndexSession ReadView(CodeIndex data,string name) => new(git,options,data.Sha,name,address)
    {
        publication=new(name,data),stage=ProgressStage,disk=DiskStatus,unityHealth=UnityStatus,peak=PeakMiB,retainedTimings=Timings
    };

    public IResult Status(string? sha,bool? details,string? path,bool? preview,string serverId,int uptime,ReviewIndex.MonitorState? monitor,string? githubRepository,IndexSession main)
    {
        var pending=Volatile.Read(ref browsing);
        var (name,data) = Published;
        var error = Volatile.Read(ref failed);
        var progress = Volatile.Read(ref stage);
        var cache = DiskStatus;
        var fetchState=Volatile.Read(ref main.fetch);
        var (mainName,published)=main==this ? (name,data) : main.Published;
        bool documentsOnly=data?.DocumentsOnly??pending?.DocumentsOnly??false;
        bool textOnly=options.TextOnly||documentsOnly;
        var stats = new {
            progress, overall=progress.Overall(textOnly), target=Volatile.Read(ref target), busy=elapsed.IsRunning,
            timings=Timings,overlay=data?.IsOverlay,FullReason,Changes,
            elapsed=Math.Round(elapsed.Elapsed.TotalSeconds,1), uptime,
            memory=SampleMemory(), peak=Volatile.Read(ref peak), managed=GC.GetTotalMemory(false)/1048576,
            serverId, repositoryKey=git.RepositoryKey, previousRepositoryKey=git.PreviousRepositoryKey,
            githubRepository, monitor, review, incremental=data?.Incremental, unityMode=options.Unity, unityPack=data?.Unity?.UsesPack, unity=data?.Unity?.Summary,
            mainBranch=mainName,mainSha=published?.Sha??main.Target,mainReady=published!=null,
            defaultBranch=options.Ref,mainError=main.Failure!=null,mainBusy=main.Busy,
            canFetch=!options.Offline&&!options.Demo,lastFetchSuccess=fetchState.LastSuccess,
            autoFetch=review?0:options.AutoFetch, autoFetchAt=fetchState.At, autoFetchError=fetchState.Error,
            fileScanned=path!=null && pending?.Scanned(path)==true, name=git.Name, branch=name, watch=review?0:options.Watch, textOnly, documentsOnly, options.Demo,
            lastIndexed=data?.Indexed, indexedFiles=data?.Files.Count, indexedSeconds=data?.Seconds,
            references=data?.References, error, cache,
            fileWork=progress.Number==3 && data?.Sha==Target && error==null ? data.FileWork(cache.State) : null,
            unityHealth=UnityStatus,diagnostics=details==true ? ErrorGroups : null
        };
        if (data == null && pending != null)
        {
            if (sha==pending.Sha) return Results.Ok(new { ready=false, preview=true, pending.Sha, stats });
            return Results.Ok(new { ready=false, preview=true, pending.Sha, files=pending.Blobs.Keys, pending.History, stats });
        }
        if (data == null) return Results.Ok(new { ready=false, stats });
        if (sha == data.Sha && preview!=true) return Results.Ok(new { ready=true, data.Sha, stats });
        return Results.Ok(new { ready=true, data.Sha, files=data.Files.Keys, data.History, stats });
    }

    Stage stage = new(-1,0,0,0,0,0,0);
    private sealed record FetchState(DateTimeOffset? At,string? Error,DateTimeOffset? LastSuccess=null);
    FetchState fetch = new(null,null);
    CacheStatus disk = new(options.NoCache?"disabled":"checking");
    ErrorSummary diagnostics = new();
    string? failed = null;
    IndexPreview? browsing = null;
    readonly Stopwatch elapsed = new Stopwatch();
    string target = initial;
    long peak = 0;
    long SampleMemory()
    {
        long mb = Environment.WorkingSet / 1048576;
        long old = Volatile.Read(ref peak);
        while (mb > old)
        {
            if (Interlocked.CompareExchange(ref peak,mb,old) == old) break;
            old = Volatile.Read(ref peak);
        }
        return mb;
    }

    void Progress(Stage next)
    {
        if (stage.Number != next.Number || (next.Done % 500 == 0 && stage != next))
            Console.WriteLine($"{next.Label} · {next.Done:N0}/{next.Total:N0} · RSS {SampleMemory()} MiB");
        else SampleMemory();
        Volatile.Write(ref stage,next);
    }

    public void PreparePreview(CodeIndex? baseline,CancellationToken token)
    {
        if(!review || Current!=null || Preview!=null) return;
        token.ThrowIfCancellationRequested();
        var preview=new IndexPreview(git,options,Target,null,baseline);
        token.ThrowIfCancellationRequested();
        Volatile.Write(ref browsing,preview);
    }

    public void Publish(string sha, CodeIndex? baseline = null, CancellationToken token=default,string? branchName=null)
    {
        using var measurement=AgentMetrics.Measure(AgentMetrics.Stage.Index);
        token.ThrowIfCancellationRequested();
        using var reads=new GitSource.BlobReads();
        clock=null;
        fullReason=null;
        partial=false;
        changes=null;
        void Report(Stage next)
        {
            token.ThrowIfCancellationRequested();
            if(next.Partial)partial=true;
            if(next.Number==1 && clock is {Declarations:<0} d)clock=d with {Declarations=elapsed.ElapsedMilliseconds};
            if(next.Number==2 && clock is {References:<0} r)clock=r with {References=elapsed.ElapsedMilliseconds};
            if(next.Number==2 && next.Done>0 && clock is {FirstSemanticFile:<0} f)
                clock=f with {FirstSemanticFile=elapsed.ElapsedMilliseconds};
            Progress(next);
        }
        Volatile.Write(ref target,sha);
        Volatile.Write(ref diagnostics,new ErrorSummary());
        Volatile.Write(ref failed,null);
        elapsed.Restart();
        clock=new(reads);
        Volatile.Write(ref disk,new CacheStatus(options.NoCache?"disabled":"checking"));
        Progress(new(-1,0,0,0,0,0,0));
        Console.WriteLine($"{git.Name} · {branchName??Branch} · {sha[..7]}");
        Volatile.Write(ref unityHealth,null);
        if(review) PreparePreview(baseline,token);
        IndexPreview? preview = Preview;
        // When Code is pinned elsewhere, derive the committed checkout tree
        // from the primary's object IDs once. Keep this snapshot independent
        // so its own worktree overlay never has to translate two sets of IDs.
        if(!review && baseline!=null && Current==null)
            preview=new IndexPreview(git,options,sha,null,baseline);
        string[]? paths=preview?.BaseSha==baseline?.Sha ? preview?.ChangedPaths : null;
        if (paths!=null)
            changes=new(paths.Count(options.Accepts),
                paths.Count(p=>p.EndsWith(".asmdef",StringComparison.OrdinalIgnoreCase)),
                paths.Count(p=>p.EndsWith(".asmref",StringComparison.OrdinalIgnoreCase)),
                paths.Count(CodeIndex.Configuration));
        UnityGraph LoadGraph()=>new(git,sha,options,health=>Volatile.Write(ref unityHealth,health),
            baseline?.Unity,paths,retainCompilations:!review);
        var unity = options.Unity ? LoadGraph() : null;
        clock=clock with {Graph=elapsed.ElapsedMilliseconds};
        if (!review && !options.Benchmark && !options.Demo && Current==null)
        {
            preview??=new IndexPreview(git,options,sha,unity);
            if (preview.Blobs.Count>0) Volatile.Write(ref browsing,preview);
        }
        // Review artifacts always refer to the selected branch, never to another
        // PR. If it could not be cached, keep this review in memory only.
        var parent=review ? baseline : null;
        clock=clock with {Cache=elapsed.ElapsedMilliseconds};
        SnapshotStore? store = null;
        CodeIndex? next = null;
        if (!options.NoCache && review && parent?.CacheIdentity==null)
            Volatile.Write(ref disk,new CacheStatus("unavailable",0,"The branch snapshot is unavailable. Review kept in memory."));
        else if (!options.NoCache)
        {
            try
            {
                using var metric=AgentMetrics.Measure(AgentMetrics.Stage.Cache);
                store = new SnapshotStore(git,options,sha,unity,parent);
                next = store.Load(out long bytes);
                Volatile.Write(ref disk,next == null ? new CacheStatus("miss") : new CacheStatus("hit",bytes,BaseSha:parent?.Sha));
            }
            catch (Exception ex) when (ex is IOException or InvalidDataException or UnauthorizedAccessException or ArgumentException or FormatException)
            {
                Console.Error.WriteLine("Cache read failed, rebuilding: "+ex.Message);
                Volatile.Write(ref disk,new CacheStatus("miss",0,"Could not load snapshot. Rebuilding from Git."));
            }
        }
        token.ThrowIfCancellationRequested();
        clock=clock with {Build=elapsed.ElapsedMilliseconds};
        if (next == null)
        {
            Dictionary<string,string[]?>? staged=parent?.Tree==null?null:new(StringComparer.Ordinal);
            if (unity != null)
            {
                try
                {
                    // A live PR and its base share the same options and compiler.
                    // A different set of matched Bee responses can change the aggregate
                    // key. Only compare per-unit inputs if shared hashes still match.
                    var previous = Current ?? baseline;
                    string? reason=previous==null?"noBaseline":
                        previous.Profile!=store?.Profile || previous.Unity?.ProfileKey!=unity.ProfileKey?"profileChanged":
                        store==null && options.Libraries.Count>0?"uncachedLibraries":null;
                    if (reason=="profileChanged" && review && options.Libraries.Count==0 &&
                        changes is {ChangedAsmdefs:>0} && previous?.Unity is {} basis && unity.CanCompareBee(basis))
                        reason=null;
                    if (reason!=null)
                        previous = store?.Previous();
                    if (previous==null) fullReason=reason;
                    else
                    {
                        reason=null;
                        next = CodeIndex.Update(git,sha,options,unity,previous,Report,diagnostics,preview,review,
                            code=>reason=code switch {
                                "assemblySetChanged" or "allAssembliesAffected" or "graphCycle" or
                                "configurationChanged" or "documentsOnly" or "noSources"=>code,
                                _=>"other"
                            },staged);
                        if (next==null) fullReason=reason??"other";
                    }
                }
                catch (Exception ex) when (ex is not (OutOfMemoryException or OperationCanceledException))
                {
                    Console.Error.WriteLine("Incremental update failed, retrying full index: "+ex.Message);
                    fullReason="incrementalError";
                    partial=false;
                    clock=clock with {Declarations=-1,References=-1,FirstSemanticFile=-1};
                    Volatile.Write(ref diagnostics,new ErrorSummary());
                }
                if (next==null && unity.ActiveNames.Length>0) unity=LoadGraph();
            }
            else fullReason=preview?.DocumentsOnly==true?"documentsOnly":options.TextOnly?"textOnly":"nonUnity";
            token.ThrowIfCancellationRequested();
            next ??= CodeIndex.Build(git,sha,options,unity,Report,diagnostics,preview,parent,staged);
            token.ThrowIfCancellationRequested();
            if (unity!=null) next.Incremental ??= new("full",unity.ActiveNames.Length,0,ChangedFiles:changes?.ChangedFiles??0);
            if (store!=null && next.Incremental?.Mode=="unchanged")
                Volatile.Write(ref disk,new CacheStatus("reused",BaseSha:parent?.Sha));
            else if (store != null)
            {
                clock=clock with {Saving=elapsed.ElapsedMilliseconds};
                Progress(new(4,next.Files.Count,next.Files.Count,next.LineCount,next.Symbols.Count,next.Errors,next.Skipped,next.References));
                try
                {
                    Volatile.Write(ref disk,new CacheStatus("saved",store.Save(next),BaseSha:parent?.Sha));
                }
                catch (Exception ex) when (ex is IOException or InvalidDataException or UnauthorizedAccessException)
                {
                    Console.Error.WriteLine("Cache write failed: "+ex.Message);
                    Volatile.Write(ref disk,new CacheStatus("unavailable",0,"Snapshot write failed. Serving from memory."));
                }
                clock=clock with {Saved=elapsed.ElapsedMilliseconds};
            }
        }
        else if (unity != null)
        {
            if (!next.DocumentsOnly) unity.CountFiles(next.Files.Values);
            next.Incremental=new("hit",0,unity.ActiveNames.Length,parent?.Sha);
        }
        token.ThrowIfCancellationRequested();
        next.Tree=preview?.Blobs ?? next.Tree;
        next.TextOnlyIndex=options.TextOnly;
        next.DescribeSkips(git,options,baseline);
        next.Preview = null;
        next.Profile = store?.Profile;
        next.Unity = unity;
        if(!review && unity!=null && !options.Benchmark)next.PrepareReviews(unity);
        if (next.Incremental!=null) Console.WriteLine(next.Incremental);
        if (unity != null) Console.WriteLine($"Unity · {unity.Summary}");
        elapsed.Stop();
        Console.WriteLine($"Disk cache: {disk.State} · {disk.Bytes} bytes · total {elapsed.Elapsed.TotalSeconds:F2}s");
        Console.WriteLine($"{next.Files.Count:N0} files · {next.LineCount:N0} lines · {next.Symbols.Count:N0} symbols · " +
            $"{next.References:N0} references · original build {next.Seconds}s · {next.Skipped} skipped · {next.Errors:N0} Roslyn errors");
        Progress(new(3,next.Files.Count,next.Files.Count,next.LineCount,next.Symbols.Count,next.Errors,next.Skipped,next.References));
        Console.WriteLine($"Sampled peak RSS {peak} MiB");
        foreach (var group in next.Diagnostics.Take(5))
            Console.WriteLine($"{group.Code}: {group.Count:N0} errors");
        Volatile.Write(ref failed,null);
        Volatile.Write(ref publication,new(branchName??Branch,next));
        Volatile.Write(ref browsing,null);
        if (!options.Benchmark) Console.WriteLine($"Ready: {address}");
    }
}
