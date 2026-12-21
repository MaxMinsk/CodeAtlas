using System.Diagnostics;
using System.IO.Compression;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Text.Json.Serialization;
using Microsoft.CodeAnalysis.CSharp;

// Status responses are useful inputs, but are never serialized into a report.
// Copy only typed counters and timestamps, and translate text to closed vocabularies.
sealed class DiagnosticReport(GitSource git,Options options,IndexSession main,ReviewIndex revisions,Stopwatch uptime,ReviewHub reviews)
{
    public enum EventKind { Started, StatusChanged, IndexStarted, IndexReady, IndexFailed, FetchReady, FetchFailed,
        ServerFailed, AccountsChecked, ReviewObjectsChecked, GitHubReviewFailed, GitReviewFailed }

    private const int EventLimit=32;
    public readonly AgentJournal Agents=new();
    private static readonly JsonSerializerOptions Json=new(JsonSerializerDefaults.Web) {
        Converters={new JsonStringEnumConverter<EventKind>(JsonNamingPolicy.CamelCase,allowIntegerValues:false)}
    };
    private readonly object sync=new();
    private readonly Queue<Event> events=new(EventLimit);
    private State? last;
    private sealed record RequestError(DateTimeOffset At,string Area,int Status,long ElapsedMs,string? Failure);
    private readonly Queue<RequestError> requests=new(EventLimit);

    public async Task ObserveRequest(HttpContext context,RequestDelegate next)
    {
        long start=Stopwatch.GetTimestamp();
        Exception? error=null;
        try{await next(context);}
        catch(Exception ex){error=ex;throw;}
        finally{
            int status=context.RequestAborted.IsCancellationRequested?499:error!=null?500:context.Response.StatusCode;
            if(status>=400){
                var path=context.Request.Path;
                string area=path.StartsWithSegments("/api/agent")?"agent":path.StartsWithSegments("/api/index")?"index":
                    path.StartsWithSegments("/api/review")?"review":path.StartsWithSegments("/api/branches")?"branches":
                    path.StartsWithSegments("/api/local")?"local":"api";
                lock(sync){
                    if(requests.Count==EventLimit)requests.Dequeue();
                    requests.Enqueue(new(DateTimeOffset.UtcNow,area,status,(long)Stopwatch.GetElapsedTime(start).TotalMilliseconds,Failure(error)));
                }
            }
        }
    }
    private sealed record Event(DateTimeOffset At,EventKind Kind,int? Stage,string? Cache,string? Failure,string[] Components);
    private sealed record State(int? Stage,bool Ready,bool Busy,bool Failed,string Cache,bool FetchError,
        string? PrSource,bool PrBusy,bool PrFailed);

    public void Record(EventKind kind,Exception? error=null)
    {
        lock (sync)
        {
            Add(NewEvent(kind,last,error));
            var report=Capture();
            if (options.Desktop) Write(report);
        }
    }

    public void Observe()
    {
        if (!options.Desktop) return;
        lock (sync)
        {
            var previous=last;
            var report=Capture();
            if (last!=previous) Write(report);
        }
    }

    public async Task Sample(CancellationToken stop)
    {
        using var timer=new PeriodicTimer(TimeSpan.FromSeconds(4));
        try
        {
            while (await timer.WaitForNextTickAsync(stop))
                lock (sync) Write(Capture());
        }
        catch (OperationCanceledException) when (stop.IsCancellationRequested) { }
    }

    public byte[] Zip()
    {
        object report;
        string text;
        lock (sync) report=Capture(out text);
        using var output=new MemoryStream();
        using (var zip=new ZipArchive(output,ZipArchiveMode.Create,leaveOpen:true))
        {
            using (var entry=zip.CreateEntry("diagnostics.json",CompressionLevel.Fastest).Open())
                JsonSerializer.Serialize(entry,report,new JsonSerializerOptions(Json){WriteIndented=true});
            using var summary=new StreamWriter(zip.CreateEntry("summary.txt",CompressionLevel.Fastest).Open());
            summary.Write(text);
        }
        return output.ToArray();
    }

    public static void StartupFailure(Exception error) => Write(new {
        schemaVersion=1,capturedAt=DateTimeOffset.UtcNow,runtime=Runtime(),events=new[] { NewEvent(EventKind.ServerFailed,null,error) }
    });

    private static void Write(object report) => Desktop.Protocol.WriteLine("CODEATLAS_DIAGNOSTICS "+JsonSerializer.Serialize(report,Json));

    private object Capture()=>Capture(out _);
    private object Capture(out string summaryText)
    {
        var data=main.Current;
        var stage=main.ProgressStage;
        var cache=main.DiskStatus;
        var monitor=revisions.Monitor;
        var queue=revisions.Statistics;
        var unity=data?.Unity?.Summary;
        var update=data?.Incremental;
        bool fetchError=main.FetchFailed;
        bool prError=monitor?.Error!=null;
        bool prBuildError=monitor?.Failed!=null;
        var state=new State(stage.Number,data!=null,main.Busy,main.Failure!=null,CacheState(cache.State),fetchError,
            monitor?.Source switch { "github"=>"github", "git"=>"git", _=>null },
            monitor?.Building??false,prError || prBuildError);
        if (last!=state)
        {
            last=state;
            Add(NewEvent(EventKind.StatusChanged,state,null));
        }
        var health=main.UnityStatus;
        bool documentsOnly=data?.DocumentsOnly??main.Preview?.DocumentsOnly??false;
        static bool SafeCode(ErrorGroup g)=>g.Code.Length is >=4 and <=7 && g.Code.StartsWith("CS",StringComparison.Ordinal)
            && g.Code.AsSpan(2).IndexOfAnyExceptInRange('0','9')<0;
        var groups=main.ErrorGroups.Where(SafeCode).Take(100).ToArray();
        var byProfile=stage.Number==3 && data?.Unity!=null
            ? data.ErrorsByProfile().GroupBy(a=>a.Profile).Select(bucket=>new {
                profile=bucket.Key, assembliesWithErrors=bucket.Count(),
                errors=bucket.Sum(a=>a.Groups.Sum(g=>g.Count)),
                missingReferences=bucket.Sum(a=>a.Groups.Where(g=>g.Code=="CS0012").Sum(g=>g.Count))
            }).OrderByDescending(row=>row.errors).ToArray() : null;
        var missing=groups.FirstOrDefault(g=>g.Code=="CS0012")?.Missing;
        var summary=new List<string>{
            $"CodeAtlas | {RuntimeInformation.ProcessArchitecture} | .NET {Environment.Version}",
            $"Index {(state.Failed?"failed":state.Busy?"running":state.Ready?"ready":"starting")} | stage {stage.Number} | {stage.Done}/{stage.Total} | skipped {stage.Skipped} | cache {state.Cache}",
            $"Roslyn errors {stage.Errors}"
        };
        if (documentsOnly) summary.Add("Documents only | No C# files in scope | Roslyn off");
        if (state.Cache=="hit" && data!=null)
            summary.Add($"Restored index built {data.Indexed:O} | No Roslyn reanalysis on this launch");
        if (byProfile!=null)
            foreach (var row in byProfile)
                summary.Add($"Unity {row.profile} | {row.assembliesWithErrors} assemblies with errors | {row.errors} errors | CS0012 x {row.missingReferences}");
        if (missing!=null)
            summary.Add("CS0012 by missing assembly kind | "+string.Join(", ",missing.OrderByDescending(p=>p.Value).Select(p=>$"{p.Key} {p.Value}")));
        if (health!=null)
        {
            summary.Add($"Unity {health.EditorVersion??"unknown"} | source {health.Source} | {(options.UnityRefs==null?"automatic or Git only":"explicit folder")}");
            summary.Add($"Bee projects {health.BeeProjects} | Editor DAGs {health.EditorDags} | response files {health.ResponseFiles} | matching profiles {health.MatchedProfiles}");
            if (health.EditorDagKind is {} kind) summary.Add($"Selected Editor DAG suffix {kind}.dag");
            summary.Add($"UnityEngine.CoreModule {(health.CoreModule?"present":"not found in profile")} | profiles with core {health.ProfilesWithCore} | missing DLLs {health.MissingDlls}");
            if (health.Advice is {} advice) summary.Add(advice);
        }
        var accounts=reviews.AccountHealth;
        summary.Add($"GitHub CLI {accounts.GhStatus} | saved accounts {accounts.GhAccountCount} | unverified {accounts.GhUnverifiedCount} | API {accounts.Access}");
        var objects=revisions.ObjectStatus;
        if (objects!=null)
            summary.Add($"PR objects | {objects.Auth} over {objects.Transport} | {objects.Stage} | {objects.Failure??(objects.Completed?"success":"in progress")} | Git exit {objects.ExitCode?.ToString()??"n/a"}");
        if (queue.Enqueued>0)
            summary.Add($"Review queue | {queue.Queued} waiting | {queue.Enqueued} admitted | {queue.Joined} shared | {queue.MemoryHits} in memory | {queue.Cancelled} cancelled | {queue.Evicted} evicted");
        void ReviewSummary(string label,ReviewIndex.BuildSample build)
        {
            string reason=build.FullReason==null?"":$" | reason {build.FullReason}";
            string changes=build.ChangedFiles==null?" | changes unknown":$" | changed C# {build.ChangedFiles}";
            if (build.ReusedFilesInAssembly>0)
                changes+=$" | rebound {build.ChangedFiles} file{(build.ChangedFiles==1?"":"s")}, reused {build.ReusedFilesInAssembly} in updated assemblies";
            if (build.ChangedConfigPaths!=null)
                changes+=$", asmdef {build.ChangedAsmdefs}, asmref {build.ChangedAsmrefs}, config total {build.ChangedConfigPaths}";
            summary.Add($"{label} | {build.Mode}{reason} | stage {build.Stage} {build.StageLabel} | {build.Done}/{build.Total}{changes} | {build.ElapsedMs} ms total | {build.QueuedMs?.ToString()??"n/a"} ms to start | {build.PreviewMs?.ToString()??"n/a"} ms to preview");
        }
        if (queue.CurrentBuild is {} active) ReviewSummary("Current review",active);
        if (queue.LastBuild is {} build) ReviewSummary("Last review",build);
        if (groups.Length>0) summary.AddRange(groups.Take(15).Select(g=>$"{g.Code} x {g.Count}  {Category(g.Code)} {string.Join(", ",KnownSymbols(g))}"));
        var agent=Agents.Snapshot();
        if(agent.Total+agent.Active>0)
            summary.Add($"Agent queries {agent.Total} | failed {agent.Failed} | active {agent.Active} | recent {agent.Recent.Length}");
        summary.AddRange(agent.Summary);
        var cli=CliErrors.Recent(git);
        var navigation=CliErrors.Recent(git,navigation:true);
        if(cli.Length+navigation.Length+requests.Count>0)
            summary.Add($"Error log | CLI {cli.Length} | navigation {navigation.Length} | API {requests.Count} | see diagnostics.json errorLog");
        foreach(var item in cli.TakeLast(3))
            summary.Add($"{item.At:O} | CLI {item.Command} | {item.Stage} | {item.Failure} | {item.ElapsedMs} ms | exit {item.ExitCode}");
        var skips=data?.SkipReasons.Values.GroupBy(reason=>reason).Select(g=>new {reason=g.Key,count=g.Count()}).ToArray();
        if(skips is {Length:>0})summary.Add("Skipped inputs | "+string.Join(", ",skips.Select(s=>$"{s.reason} {s.count}")));
        summaryText=string.Join("\n",summary)+"\n";
        return new {
            summary=summaryText,
            errorLog=new {cli,navigation,requests=requests.ToArray()},
            agent=new {agent.Active,agent.Total,agent.Failed,agent.Running,agent.Recent},
            accounts,
            roslyn=new {
                diagnosticSitesComplete=data?.CompleteDiagnostics,
                topAffectedAssemblies=data?.ErrorDetails.Where(x=>SafeCode(x.Error)).GroupBy(x=>x.Assembly)
                    .OrderByDescending(g=>g.Sum(x=>x.Error.Count)).Take(10)
                    .Select(g=>new {errors=g.Sum(x=>x.Error.Count),groups=g.Select(x=>new {x.Error.Code,x.Error.Count}).Take(10)}),
                stage.Errors,groups=groups.Select(g=>new { g.Code,g.Count,category=Category(g.Code),knownSymbols=KnownSymbols(g) }),
                assembliesWithErrors=stage.Number==3?data?.AssembliesWithErrors:null,
                byProfile, missingAssemblyKinds=missing
            },
            schemaVersion=1,capturedAt=DateTimeOffset.UtcNow,runtime=Runtime(),
            settings=new {
                options.Desktop,options.Demo,options.TextOnly,options.Unity,options.Offline,
                caching=!options.NoCache,hasUnityReferences=options.UnityRefs!=null,options.MaxKiB,
                watchSeconds=options.Watch,autoFetchSeconds=options.AutoFetch,prWatchSeconds=options.WatchPrs,
                includeCount=options.Includes.Count,excludeCount=options.Excludes.Count,defineCount=options.Defines.Count,
                libraryCount=options.Libraries.Count,reviewRepositoryCount=options.ReviewRepos.Count
            },
            memory=new {
                workingSetBytes=Environment.WorkingSet,managedBytes=GC.GetTotalMemory(false),
                peakWorkingSetMiB=main.PeakMiB,uptimeSeconds=(long)uptime.Elapsed.TotalSeconds
            },
            index=new {
                skipReasons=skips,skipDetailsComplete=data!=null&&data.SkipReasons.Count==data.Skipped,
                state.Ready,state.Busy,state.Failed,documentsOnly,preview=main.Preview!=null,main.Timings,main.FullReason,main.Changes,
                progress=new { stage.Number,stage.Done,stage.Total,stage.Lines,stage.Symbols,stage.Errors,stage.Skipped,stage.Links,
                    percent=stage.Overall(options.TextOnly||documentsOnly) },
                files=data?.Files.Count,lines=data?.LineCount,symbols=data?.Symbols.Count,references=data?.References,
                skipped=data?.Skipped,errors=data?.Errors,indexedAt=data?.Indexed,indexedSeconds=data?.Seconds,
                incremental=update==null?null:new {
                    mode=update.Mode switch { "full"=>"full", "unchanged"=>"unchanged", "partial"=>"partial", "hit"=>"hit", _=>"other" },
                    update.Rebuilt,update.Reused,update.ChangedFiles,update.ContextAssemblies,update.ReusedFilesInAssembly
                }
            },
            unity=new {
                enabled=options.Unity,pack=data?.Unity?.UsesPack,health,
                fallbackAssemblies=unity?.FallbackAssemblies,assembliesWithoutCore=unity?.AssembliesWithoutCore,
                unresolvedExternal=unity?.UnresolvedExternal,excludedAssemblies=unity?.ExcludedAssemblies,
                assemblies=unity?.Assemblies,edges=unity?.Edges,external=unity?.External,
                textOnly=unity?.TextOnly,editorReferences=unity?.EditorRefs,warnings=unity?.Warnings
            },
            cache=new { state=state.Cache,bytes=cache.Bytes,warning=cache.Warning!=null },
            background=new {
                fileHistory=reviews.History.Snapshot(),
                git=new { attemptedAt=main.FetchTime,failed=fetchError },
                pr=new { objects,source=state.PrSource,checkedAt=monitor?.Checked,open=monitor?.Open,
                    building=state.PrBusy,pollFailed=prError,buildFailed=prBuildError,
                    queue.Queued,queue.Enqueued,queue.Joined,queue.MemoryHits,queue.Cancelled,queue.Evicted,queue.CurrentBuild,queue.LastBuild,
                    retained=monitor?.Retained,capacity=monitor?.Capacity,active=monitor?.Active }
            },
            events=events.ToArray()
        };
    }

    internal static string Category(string code)=>code switch {
        "CS0246" or "CS0234" or "CS0400"=>"unresolved type or namespace",
        "CS0012" or "CS0006" or "CS0518" or "CS1705"=>"missing or incompatible reference",
        "CS0103"=>"unresolved name",
        "CS1061" or "CS0117"=>"unresolved member",
        "CS0433" or "CS0101" or "CS0111"=>"duplicate definition",
        "CS0122"=>"inaccessible symbol",
        "CS1503" or "CS0029"=>"type mismatch",
        _=>"compiler diagnostic"
    };
    private static string[] KnownSymbols(ErrorGroup group)
    {
        string[] known=["UnityEngine","UnityEditor","Camera","GameObject","MonoBehaviour","Debug","NUnit","Assert",
            "SerializeField","SerializeFieldAttribute","ScriptableObject","UnityEngine.CoreModule","UnityEditor.CoreModule",
            "Vector3","Transform","Unity","System","System.Runtime","netstandard","mscorlib","Newtonsoft"];
        return known.Where(symbol=>group.Examples.Any(e=>e.Message.Contains("'"+symbol+"'",StringComparison.Ordinal))).ToArray();
    }

    private static string CacheState(string? value) => value switch {
        "disabled"=>"disabled", "checking"=>"checking", "hit"=>"hit", "miss"=>"miss", "reused"=>"reused",
        "saved"=>"saved", "unavailable"=>"unavailable", _=>"unknown"
    };

    private static object Runtime()=>new {
        backend=typeof(DiagnosticReport).Assembly.GetName().Version?.ToString(),
        dotnet=Environment.Version.ToString(),roslyn=typeof(CSharpCompilation).Assembly.GetName().Version?.ToString(),
        os=OperatingSystem.IsWindows()?"windows":OperatingSystem.IsMacOS()?"macos":OperatingSystem.IsLinux()?"linux":"other",
        osVersion=Environment.OSVersion.Version.ToString(),processorCount=Environment.ProcessorCount,
        architecture=RuntimeInformation.ProcessArchitecture switch { Architecture.X64=>"x64",Architecture.Arm64=>"arm64",Architecture.X86=>"x86",_=>"other" }
    };

    private static Event NewEvent(EventKind kind,State? state,Exception? error) =>
        new(DateTimeOffset.UtcNow,kind,state?.Stage,state?.Cache,Failure(error),error==null?[]:
            (new StackTrace(error,false).GetFrames() ?? []).Take(24).Select(frame=>Component(frame.GetMethod()?.DeclaringType))
                .OfType<string>().Distinct().Take(8).ToArray());

    internal static string? Failure(Exception? error) => error switch {
        null=>null, OperationCanceledException=>"canceled", TimeoutException=>"timeout", UnauthorizedAccessException=>"accessDenied",
        InvalidDataException=>"invalidData", System.ComponentModel.Win32Exception=>"process", IOException=>"io",
        JsonException=>"json", ArgumentException=>"invalidArgument", InvalidOperationException=>"invalidOperation",
        ReviewException=>"review", HttpRequestException=>"http", _=>"other"
    };

    private static string? Component(Type? type)
    {
        while (type?.DeclaringType is {} outer) type=outer;
        if (type==typeof(GitSource) || type==typeof(ReviewObjects)) return "git";
        if (type==typeof(CodeIndex) || type==typeof(IndexSession) || type==typeof(IndexPreview)) return "index";
        if (type==typeof(UnityGraph) || type==typeof(UnityReferences)) return "unity";
        if (type==typeof(SnapshotStore)) return "cache";
        if (type==typeof(ReviewIndex) || type==typeof(ReviewHub) || type==typeof(GithubReviews) || type==typeof(GitPulls)) return "review";
        if (type==typeof(Program) || type==typeof(Desktop)) return "server";
        return null;
    }

    private void Add(Event entry)
    {
        if (events.Count==EventLimit) events.Dequeue();
        events.Enqueue(entry);
    }
}
