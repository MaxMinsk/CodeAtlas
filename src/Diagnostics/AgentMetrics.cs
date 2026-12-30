using System.Diagnostics;
using System.Text.Json;
using System.Text.Json.Nodes;

// Keep only counters and closed vocabulary labels. Never retain requests, responses or exception text.
sealed class AgentJournal
{
    readonly Queue<(object Sample,string Summary)> recent=new();
    readonly HashSet<AgentMetrics> active=[];
    int total,failed;
    public void Start(AgentMetrics request){lock(recent)active.Add(request);}
    public void Finish(AgentMetrics request,object sample,string summary,bool success)
    {
        lock(recent){
            active.Remove(request);total++;
            if(!success)failed++;
            if(recent.Count>=16)recent.Dequeue();
            recent.Enqueue((sample,summary));
        }
    }
    public (int Total,int Failed,int Active,object[] Running,object[] Recent,string[] Summary) Snapshot()
    {
        lock(recent)return(total,failed,active.Count,active.Take(8).Select(x=>x.Progress()).ToArray(),
            recent.Select(x=>x.Sample).ToArray(),recent.TakeLast(3).Select(x=>x.Summary).ToArray());
    }
}

sealed class AgentMetrics:IDisposable
{
    public enum Stage {Git,Discovery,Cache,Graph,Serialization,Wait,Analysis,Preparation,Index}
    static readonly AsyncLocal<AgentMetrics?> Current=new();
    readonly AgentMetrics? previous=Current.Value;
    readonly AgentJournal? journal;
    readonly long start=Stopwatch.GetTimestamp();
    readonly long[] ticks=new long[(int)Stage.Index+1];
    readonly int[] running=new int[(int)Stage.Index+1];
    int gitCalls,captures;
    string operation="unknown",outcome="failed";
    object? local,impact,coverage,frontier,profile;
    public static void Profile(UnityGraph? graph)
    {
        if (Current.Value is not {} metrics) return;
        var health=graph?.Health;
        metrics.profile=new {source=health?.Source??"plain",matchedProfiles=health?.MatchedProfiles,
            responseFiles=health?.ResponseFiles,missingDlls=health?.MissingDlls,coreModule=health?.CoreModule,
            failure=health?.Failure};
    }
    public static void Frontier(int direct,int structural,int? apiRoots,int downstream,int saved,
        int prepared,int parsed,int syntaxReused)
    {
        if (Current.Value is {} metrics)
            metrics.frontier=new {direct,structural,apiRoots,downstream,saved,prepared,parsed,syntaxReused};
    }
    public AgentMetrics(AgentJournal? journal=null)
    {
        this.journal=journal;
        journal?.Start(this);
        Current.Value=this;
    }
    public void Command(string command)=>operation=AgentQuery.Names.Contains(command)?command:"unknown";
    public void Review(bool prepare)=>operation=prepare?"review-prepare":"review-impact";
    public void Complete(bool success)=>outcome=success?"ok":"stale";
    public object Progress()=>new {operation,elapsedMs=(long)Stopwatch.GetElapsedTime(start).TotalMilliseconds,
        stages=Enum.GetValues<Stage>().Where(s=>Volatile.Read(ref running[(int)s])>0).Select(s=>s.ToString()).ToArray(),gitCalls,captures};
    public static void Coverage(CodeIndex current,CodeIndex? basis,int? added,int? removed)
    {
        if(Current.Value is {} metrics)metrics.coverage=new {current.Errors,current.Skipped,baseErrors=basis?.Errors,
            added,removed,unresolved=current.Unity?.Summary.UnresolvedExternal,textOnly=current.Unity?.Summary.TextOnly};
    }
    public void Failure(Exception e)=>outcome=e switch {
        AgentQuery.Ambiguous=>"ambiguous",ArgumentException=>"invalid",OperationCanceledException=>"cancelled",
        InvalidDataException=>"invalidData",IOException=>"io",UnauthorizedAccessException=>"access",_=>"failed"};
    public static void Local(CodeIndex index,string cache,int inputs,int sources,bool pinned)
    {
        if(Current.Value is {} metrics)metrics.local=new {
            cache=cache is "memory" or "clean" or "hit" or "saved" or "pinned" or "disabled"?cache:"other",
            inputs,sources,pinned,index.Errors,index.Skipped,rebuilt=index.Incremental?.Rebuilt,reused=index.Incremental?.Reused};
    }
    public static void Impact(int contracts,int possible,int warnings,bool truncated)
    {
        if(Current.Value is {} metrics)metrics.impact=new {contracts,possible,warnings,truncated};
    }
    sealed class Timer(AgentMetrics owner,Stage stage):IDisposable
    {
        readonly long begin=Stopwatch.GetTimestamp();
        public void Dispose(){
            Interlocked.Add(ref owner.ticks[(int)stage],Stopwatch.GetTimestamp()-begin);
            Interlocked.Decrement(ref owner.running[(int)stage]);
        }
    }
    public static IDisposable? Measure(Stage stage)
    {
        if(Current.Value is not {} metrics)return null;
        Interlocked.Increment(ref metrics.running[(int)stage]);
        if(stage==Stage.Git)Interlocked.Increment(ref metrics.gitCalls);
        if(stage==Stage.Discovery)Interlocked.Increment(ref metrics.captures);
        return new Timer(metrics,stage);
    }
    long Ms(Stage stage)=>ticks[(int)stage]*1000/Stopwatch.Frequency;
    // Changes needs just the durations for this prepare request, including
    // any additional work to load a checkout different from the Code tab.
    public static object? PrepareTimings()=>Current.Value is {} m ? new {
        elapsedMs=(long)Stopwatch.GetElapsedTime(m.start).TotalMilliseconds,
        discoveryMs=m.Ms(Stage.Discovery),indexMs=m.Ms(Stage.Index),waitMs=m.Ms(Stage.Wait),
        analysisMs=m.Ms(Stage.Analysis),cacheReadMs=m.Ms(Stage.Cache)
    } : null;
    // Inclusive durations. Git can run inside discovery, and cache reads inside indexing.
    object Timing()=>new {elapsedMs=(long)Stopwatch.GetElapsedTime(start).TotalMilliseconds,
        gitMs=Ms(Stage.Git),gitCalls,discoveryMs=Ms(Stage.Discovery),captures,cacheReadMs=Ms(Stage.Cache),
        graphMs=Ms(Stage.Graph),serializationMs=Ms(Stage.Serialization),waitMs=Ms(Stage.Wait),indexMs=Ms(Stage.Index),
        preparationMs=Ms(Stage.Preparation),analysisMs=Ms(Stage.Analysis),frontier,profile};
    public JsonObject Result(object result)
    {
        JsonObject node;
        using(Measure(Stage.Serialization))node=JsonSerializer.SerializeToNode(result,JsonSerializerOptions.Web)!.AsObject();
        node[node.ContainsKey("timings")?"cliTimings":"timings"]=JsonSerializer.SerializeToNode(Timing());
        outcome="ok";
        return node;
    }
    public void Dispose()
    {
        Current.Value=previous;
        journal?.Finish(this,new {at=DateTimeOffset.UtcNow,operation,outcome,timings=Timing(),local,impact,coverage},
            $"Agent {operation} | {outcome} | {(long)Stopwatch.GetElapsedTime(start).TotalMilliseconds} ms | Git {Ms(Stage.Git)} ms ({gitCalls} calls) | discovery {Ms(Stage.Discovery)} ms | index {Ms(Stage.Index)} ms | graph {Ms(Stage.Graph)} ms",
            outcome=="ok");
    }
}
