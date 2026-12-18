using System.Diagnostics;
using System.IO.Compression;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Text.Json.Serialization;
using Microsoft.CodeAnalysis.CSharp;

// Status responses are useful inputs, but are never serialized into a report.
// Copy only typed counters and timestamps, and translate text to closed vocabularies.
sealed class DiagnosticReport(Options options,IndexSession main,ReviewIndex revisions,Stopwatch uptime)
{
    public enum EventKind { Started, StatusChanged, IndexStarted, IndexReady, IndexFailed, FetchReady, FetchFailed, ServerFailed }

    private const int EventLimit=32;
    private static readonly JsonSerializerOptions Json=new(JsonSerializerDefaults.Web) {
        Converters={new JsonStringEnumConverter<EventKind>(JsonNamingPolicy.CamelCase,allowIntegerValues:false)}
    };
    private readonly object sync=new();
    private readonly Queue<Event> events=new(EventLimit);
    private State? last;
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
        lock (sync) report=Capture();
        using var output=new MemoryStream();
        using (var zip=new ZipArchive(output,ZipArchiveMode.Create,leaveOpen:true))
        using (var entry=zip.CreateEntry("diagnostics.json",CompressionLevel.Fastest).Open())
            JsonSerializer.Serialize(entry,report,Json);
        return output.ToArray();
    }

    public static void StartupFailure(Exception error) => Write(new {
        schemaVersion=1,capturedAt=DateTimeOffset.UtcNow,runtime=Runtime(),events=new[] { NewEvent(EventKind.ServerFailed,null,error) }
    });

    private static void Write(object report) => Desktop.Protocol.WriteLine("CODEATLAS_DIAGNOSTICS "+JsonSerializer.Serialize(report,Json));

    private object Capture()
    {
        var data=main.Current;
        var stage=main.ProgressStage;
        var cache=main.DiskStatus;
        var monitor=revisions.Monitor;
        var unity=data?.Unity?.Summary;
        var update=data?.Incremental;
        bool fetchError=main.FetchFailed;
        bool prError=Read<string>(monitor,"Error")!=null;
        bool prBuildError=Read<string>(monitor,"failed")!=null;
        var state=new State(stage.Number,data!=null,main.Busy,main.Failure!=null,CacheState(cache.State),fetchError,
            Read<string>(monitor,"Source") switch { "github"=>"github", "git"=>"git", _=>null },
            Read<bool>(monitor,"building"),prError || prBuildError);
        if (last!=state)
        {
            last=state;
            Add(NewEvent(EventKind.StatusChanged,state,null));
        }
        return new {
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
                state.Ready,state.Busy,state.Failed,preview=main.Preview!=null,
                progress=new { stage.Number,stage.Done,stage.Total,stage.Lines,stage.Symbols,stage.Errors,stage.Skipped,stage.Links,
                    percent=stage.Overall(options.TextOnly) },
                files=data?.Files.Count,lines=data?.LineCount,symbols=data?.Symbols.Count,references=data?.References,
                skipped=data?.Skipped,errors=data?.Errors,indexedAt=data?.Indexed,indexedSeconds=data?.Seconds,
                incremental=update==null?null:new {
                    mode=update.Mode switch { "full"=>"full", "unchanged"=>"unchanged", "partial"=>"partial", "hit"=>"hit", _=>"other" },
                    update.Rebuilt,update.Reused,update.ChangedFiles,update.ContextAssemblies
                }
            },
            unity=new {
                enabled=options.Unity,pack=data?.Unity?.UsesPack,
                assemblies=Read<int?>(unity,"assemblies"),edges=Read<int?>(unity,"edges"),external=Read<int?>(unity,"external"),
                textOnly=Read<int?>(unity,"textOnly"),editorReferences=Read<bool?>(unity,"editorRefs"),warnings=Read<int?>(unity,"warnings")
            },
            cache=new { state=state.Cache,bytes=cache.Bytes,warning=cache.Warning!=null },
            background=new {
                git=new { attemptedAt=main.FetchTime,failed=fetchError },
                pr=new { source=state.PrSource,checkedAt=Read<DateTimeOffset?>(monitor,"Checked"),open=Read<int?>(monitor,"Open"),
                    building=state.PrBusy,pollFailed=prError,buildFailed=prBuildError,
                    retained=Read<int?>(monitor,"retained"),capacity=Read<int?>(monitor,"capacity"),active=Read<int?>(monitor,"active") }
            },
            events=events.ToArray()
        };
    }

    private static T? Read<T>(object? value,string name) =>
        value?.GetType().GetProperty(name)?.GetValue(value) is T field ? field : default;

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

    private static string? Failure(Exception? error) => error switch {
        null=>null, OperationCanceledException=>"canceled", TimeoutException=>"timeout", UnauthorizedAccessException=>"accessDenied",
        InvalidDataException=>"invalidData", System.ComponentModel.Win32Exception=>"process", IOException=>"io",
        JsonException=>"json", ArgumentException=>"invalidArgument", InvalidOperationException=>"invalidOperation", _=>"other"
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
