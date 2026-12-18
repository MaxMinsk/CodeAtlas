using System.Diagnostics;

// Publication is atomic per snapshot. Branch and review builds share the same
// code path, while their progress, preview and error state remain independent.
sealed class IndexSession(GitSource git, Options options, string initial, string branch, string address, bool review=false)
{
    public CodeIndex? Current => Volatile.Read(ref current);
    public IndexPreview? Preview => Volatile.Read(ref browsing);
    public string? Sha => Current?.Sha ?? Preview?.Sha;
    public string Target => Volatile.Read(ref target);
    public string? Failure => Volatile.Read(ref failed);
    public bool Busy => elapsed.IsRunning;
    public object? Timings { get; private set; }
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
    public void ReportFetch(string? error) => Volatile.Write(ref fetch,new(DateTimeOffset.UtcNow,error));

    public IResult Status(string? sha,bool? details,string? path,bool? preview,string serverId,int uptime,object? monitor)
    {
        var pending=Volatile.Read(ref browsing);
        var data = Volatile.Read(ref current);
        var error = Volatile.Read(ref failed);
        var progress = Volatile.Read(ref stage);
        var fetchState=Volatile.Read(ref fetch);
        bool documentsOnly=data?.DocumentsOnly??pending?.DocumentsOnly??false;
        bool textOnly=options.TextOnly||documentsOnly;
        var stats = new {
            progress, overall=progress.Overall(textOnly), target=Volatile.Read(ref target), busy=elapsed.IsRunning,
            timings=Timings,overlay=data?.IsOverlay,
            elapsed=Math.Round(elapsed.Elapsed.TotalSeconds,1), uptime,
            memory=SampleMemory(), peak=Volatile.Read(ref peak), managed=GC.GetTotalMemory(false)/1048576,
            serverId, repositoryKey=git.RepositoryKey, monitor, review, incremental=data?.Incremental, unityMode=options.Unity, unityPack=data?.Unity?.UsesPack, unity=data?.Unity?.Summary,
            autoFetch=review?0:options.AutoFetch, autoFetchAt=fetchState.At, autoFetchError=fetchState.Error,
            fileScanned=path!=null && pending?.Scanned(path)==true, name=git.Name, branch, watch=review?0:options.Watch, textOnly, documentsOnly, options.Demo,
            lastIndexed=data?.Indexed, indexedFiles=data?.Files.Count, indexedSeconds=data?.Seconds,
            references=data?.References, error, cache=Volatile.Read(ref disk),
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
    private sealed record FetchState(DateTimeOffset? At,string? Error);
    FetchState fetch = new(null,null);
    CacheStatus disk = new(options.NoCache?"disabled":"checking");
    ErrorSummary diagnostics = new();
    string? failed = null;
    CodeIndex? current = null;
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

    public void Publish(string sha, CodeIndex? baseline = null, CancellationToken token=default)
    {
        token.ThrowIfCancellationRequested();
        using var reads=new GitSource.BlobReads();
        long declarations=-1,references=-1;
        void Report(Stage next)
        {
            token.ThrowIfCancellationRequested();
            if(next.Number==1 && declarations<0)declarations=elapsed.ElapsedMilliseconds;
            if(next.Number==2 && references<0)references=elapsed.ElapsedMilliseconds;
            Progress(next);
        }
        Volatile.Write(ref target,sha);
        Volatile.Write(ref diagnostics,new ErrorSummary());
        Volatile.Write(ref failed,null);
        elapsed.Restart();
        Timings=null;
        Volatile.Write(ref disk,new CacheStatus(options.NoCache?"disabled":"checking"));
        Progress(new(-1,0,0,0,0,0,0));
        Console.WriteLine($"{git.Name} · {branch} · {sha[..7]}");
        Volatile.Write(ref unityHealth,null);
        if(review) PreparePreview(baseline,token);
        IndexPreview? preview = Preview;
        string[]? changes=preview?.BaseSha==baseline?.Sha ? preview?.ChangedPaths : null;
        UnityGraph LoadGraph()=>new(git,sha,options,health=>Volatile.Write(ref unityHealth,health),
            review?baseline?.Unity:null,changes);
        var unity = options.Unity ? LoadGraph() : null;
        long graphMs=elapsed.ElapsedMilliseconds;
        if (!review && !options.Benchmark && !options.Demo && Volatile.Read(ref current)==null)
        {
            preview=new IndexPreview(git,options,sha,unity);
            if (preview.Blobs.Count>0) Volatile.Write(ref browsing,preview);
        }
        // Review artifacts always refer to the selected branch, never to another
        // PR. If it could not be cached, keep this review in memory only.
        var parent=review ? baseline : null;
        long beforeCache=elapsed.ElapsedMilliseconds;
        SnapshotStore? store = null;
        CodeIndex? next = null;
        if (!options.NoCache && review && parent?.CacheIdentity==null)
            Volatile.Write(ref disk,new CacheStatus("unavailable",0,"The branch snapshot is unavailable. Review kept in memory."));
        else if (!options.NoCache)
        {
            try
            {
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
        long beforeBuild=elapsed.ElapsedMilliseconds,saveCacheMs=0;
        if (next == null)
        {
            if (unity != null)
            {
                try
                {
                    // Reuse only an identical analysis profile. With disk caching disabled,
                    // explicitly supplied DLLs can change between watch ticks.
                    var previous = Volatile.Read(ref current) ?? baseline;
                    if (previous == null || previous.Profile != store?.Profile ||
                        previous.Unity?.ProfileKey != unity.ProfileKey || (store==null && options.Libraries.Count>0))
                        previous = store?.Previous();
                    if (previous != null)
                        next = CodeIndex.Update(git,sha,options,unity,previous,Report,diagnostics,preview,review);
                }
                catch (Exception ex) when (ex is not (OutOfMemoryException or OperationCanceledException))
                {
                    Console.Error.WriteLine("Incremental update failed, retrying full index: "+ex.Message);
                    declarations=references=-1;
                    Volatile.Write(ref diagnostics,new ErrorSummary());
                }
                if (next==null && unity.ActiveNames.Length>0) unity=LoadGraph();
            }
            token.ThrowIfCancellationRequested();
            next ??= CodeIndex.Build(git,sha,options,unity,Report,diagnostics,preview);
            token.ThrowIfCancellationRequested();
            if (unity!=null) next.Incremental ??= new("full",unity.ActiveNames.Length,0);
            if (store!=null && next.Incremental?.Mode=="unchanged")
                Volatile.Write(ref disk,new CacheStatus("reused",BaseSha:parent?.Sha));
            else if (store != null)
            {
                long saving=elapsed.ElapsedMilliseconds;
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
                saveCacheMs=elapsed.ElapsedMilliseconds-saving;
            }
        }
        else if (unity != null)
        {
            unity.CountFiles(next.Files.Keys);
            next.Incremental=new("hit",0,unity.ActiveNames.Length,parent?.Sha);
        }
        token.ThrowIfCancellationRequested();
        next.Tree=preview?.Blobs ?? next.Tree;
        next.Preview = null;
        next.Profile = store?.Profile;
        next.Unity = unity;
        if(!review && unity!=null && !options.Benchmark)next.PrepareReviews(unity);
        if (next.Incremental!=null) Console.WriteLine(next.Incremental);
        if (unity != null) Console.WriteLine($"Unity · {unity.Summary}");
        elapsed.Stop();
        long finish=elapsed.ElapsedMilliseconds-saveCacheMs;
        if(references<0)references=finish;
        if(declarations<0)declarations=references;
        Timings=new {graphMs,readCacheMs=beforeBuild-beforeCache,
            prepareMs=beforeCache-graphMs+declarations-beforeBuild,
            declarationsMs=references-declarations,referencesMs=finish-references,saveCacheMs,
            reads.SourceFiles,reads.OtherObjects,localBytes=reads.Bytes,FetchedObjects};
        Console.WriteLine($"Disk cache: {disk.State} · {disk.Bytes} bytes · total {elapsed.Elapsed.TotalSeconds:F2}s");
        Console.WriteLine($"{next.Files.Count:N0} files · {next.LineCount:N0} lines · {next.Symbols.Count:N0} symbols · " +
            $"{next.References:N0} references · original build {next.Seconds}s · {next.Skipped} skipped · {next.Errors:N0} Roslyn errors");
        Progress(new(3,next.Files.Count,next.Files.Count,next.LineCount,next.Symbols.Count,next.Errors,next.Skipped,next.References));
        Console.WriteLine($"Sampled peak RSS {peak} MiB");
        foreach (var group in next.Diagnostics.Take(5))
            Console.WriteLine($"{group.Code}: {group.Count:N0} errors");
        Volatile.Write(ref failed,null);
        Volatile.Write(ref current,next);
        Volatile.Write(ref browsing,null);
        if (!options.Benchmark) Console.WriteLine($"Ready: {address}");
    }
}
