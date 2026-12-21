using System.Diagnostics;
using System.Net;
using Microsoft.Extensions.Caching.Memory;

if (args is ["agent",..var agentArgs])
{
    Environment.ExitCode=await AgentCli.Run(agentArgs);
    return;
}
if (args is ["--desktop-update",..] or ["--desktop-update-accounts"])
{
    try { await GithubReviews.RunUpdateCommand(args); }
    catch (Exception ex) when (ex is not OutOfMemoryException)
    {
        Console.Error.WriteLine("Cannot retrieve the published CodeAtlas update. Check GitHub access and try again.");
        Environment.ExitCode=ex switch {
            ReviewException {Status:401}=>3,
            ReviewException {Status:403 or 404}=>4,
            ReviewException {Status:502 or 504} or OperationCanceledException or HttpRequestException=>5,
            InvalidDataException=>6,
            _=>2
        };
    }
    return;
}
if (args is ["--checkout-activity",var checkout])
{
    try { Console.WriteLine(System.Text.Json.JsonSerializer.Serialize(await LocalCheckout.Activity(checkout),System.Text.Json.JsonSerializerOptions.Web)); }
    catch (Exception ex) when (ex is not OutOfMemoryException) { Environment.ExitCode=2; }
    return;
}
if (args is ["--inspect-repo",var repository])
{
    try { Console.WriteLine(Desktop.Inspect(repository)); }
    catch (Exception ex) when (ex is not OutOfMemoryException)
    {
        Console.Error.WriteLine("Could not inspect a local Git repository at the selected folder.");
        Environment.ExitCode=2;
    }
    return;
}
if (args.Contains("--help") || args.Contains("-h"))
{
    Console.WriteLine(Options.Help);
    return;
}
if (args.Contains("--desktop")) Desktop.StartProtocol();
Options options;
GitSource git;
string initial;
try
{
    options = Options.Parse(args);
    git = GitSource.Open(options, Directory.GetCurrentDirectory());
    initial = git.Resolve(options.Ref!);
}
catch (Exception ex)
{
    if (args.Contains("--desktop")) DiagnosticReport.StartupFailure(ex);
    Console.Error.WriteLine(ex.Message);
    Console.Error.WriteLine(Options.Help);
    Environment.ExitCode = 2;
    return;
}

if (options.ExportUnityRefs is {} export)
{
    try
    {
        new UnityGraph(git,initial,options).ExportReferences(export);
        Console.WriteLine($"Unity reference pack saved to {export}");
    }
    catch (Exception ex) { Console.Error.WriteLine(ex.Message); Environment.ExitCode = 1; }
    return;
}

string address = options.Desktop ? "desktop" : $"http://127.0.0.1:{options.Port}";
var uptime = Stopwatch.StartNew();
string serverId = Guid.NewGuid().ToString("N");
var main = new IndexSession(git,options,initial,options.Ref!,address);
if (options.Benchmark)
{
    try { main.Publish(initial); }
    catch (Exception ex) { Console.Error.WriteLine(ex.Message); Environment.ExitCode = 1; }
    return;
}

var builder = options.Desktop
    ? WebApplication.CreateBuilder(new WebApplicationOptions { ContentRootPath=AppContext.BaseDirectory,WebRootPath="wwwroot" })
    : WebApplication.CreateBuilder();
builder.Logging.SetMinimumLevel(LogLevel.Warning);
if (options.Desktop)
{
    builder.WebHost.ConfigureKestrel(server=>
    {
        server.Configure(new ConfigurationBuilder().Build());
        server.Listen(IPAddress.Loopback,Desktop.PreferredPort(git));
    });
    builder.WebHost.UseSockets(transport=>transport.CreateBoundListenSocket=Desktop.BindLoopback);
    builder.Services.Configure<HostOptions>(host=>host.ShutdownTimeout=TimeSpan.FromSeconds(2));
}
else builder.WebHost.UseUrls(address);
var app = builder.Build();
if (options.Desktop) git.DesktopStop=app.Lifetime.ApplicationStopping;
app.Use(async (context,next) =>
{
    if (context.Request.Host.Host is not ("127.0.0.1" or "localhost"))
    {
        context.Response.StatusCode = 400;
        return;
    }
    context.Response.Headers.CacheControl = "no-store";
    if(context.Request.Path=="/vendor/mermaid-frame.html")
        context.Response.Headers["Content-Security-Policy"]="default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts";
    else context.Response.Headers["Content-Security-Policy"] = "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; object-src 'none'"+
        (options.Desktop?"; connect-src 'self' ipc: http://ipc.localhost":"");
    await next();
});
app.UseDefaultFiles();
app.UseStaticFiles();
var reviews = new ReviewHub(git,options);
if (options.WatchPrs>0 && reviews.Origin==null)
{
    if (options.Desktop) DiagnosticReport.StartupFailure(new ArgumentException());
    Console.Error.WriteLine("--watch-prs requires a GitHub origin in this repository.");
    Environment.ExitCode=2;
    return;
}
var builds = new SemaphoreSlim(1);
var retryIndex = new SemaphoreSlim(0,1);
var revisions = new ReviewIndex(git,options,main,address,builds,reviews.Origin,app.Lifetime.ApplicationStopping);
var diagnostics=new DiagnosticReport(git,options,main,revisions,uptime,reviews);
app.Use(diagnostics.ObserveRequest);
revisions.ObjectsChecked+=()=>diagnostics.Record(DiagnosticReport.EventKind.ReviewObjectsChecked);
app.MapGet("/api/diagnostics.zip",()=>Results.File(diagnostics.Zip(),"application/zip","codeatlas-diagnostics.zip"));
void WakeWatcher()
{
    lock (retryIndex)
        if (retryIndex.CurrentCount==0) retryIndex.Release();
}
using var readers=new BranchReaders();
var updates=new BranchUpdates(git,options,main,diagnostics,WakeWatcher,app.Lifetime.ApplicationStopping);
updates.Map(app,serverId);
var localReview=new LocalReview(git,options);
if(!options.Demo)AgentApi.Map(app,git,main,serverId,options,diagnostics.Agents,localReview);
localReview.Map(app,serverId);
app.MapPost("/api/index/retry",(HttpRequest request)=>
{
    if (!LocalSession.Valid(request,serverId)) return Results.StatusCode(403);
    // Wake the existing watcher. Repeated clicks must not start parallel builds.
    if (main.Failure!=null) WakeWatcher();
    return Results.NoContent();
});
IndexSession? ForSha(string sha) => main.Sha==sha ? main : readers.Find(sha)??revisions.Get(sha);
app.MapGet("/api/index/health",(string sha,string? assembly,string? file,string? reason,int? offset,CancellationToken token)=>{
    var data=ForSha(sha)?.Current;
    if(data?.Sha!=sha)return Results.NotFound();
    if(offset<0||assembly?.Length>512||file?.Length>8192||reason?.Length>128)return Results.BadRequest();
    return Results.Ok(IndexHealth.Page(data,assembly,file,reason,offset??0,token));
});
app.MapGet("/api/agent/activity",()=>{
    var log=diagnostics.Agents.Snapshot();
    return new {log.Active,log.Total,log.Failed,log.Running,log.Recent};
});
app.MapGet("/api/status", (string? sha, bool? details, string? path, bool? preview, string? revision,bool? stay,string? review) =>
{
    var snapshot=!string.IsNullOrEmpty(revision)
        ? revision==main.Sha&&stay==true ? readers.Read(main,revision) : ForSha(revision)
        : stay==true?readers.Read(main,sha):main;
    if (snapshot==null) return Results.StatusCode(410);
    // The visible diff may be on a different SHA than the Code tab.
    // Extend its lease during normal polling without admitting a new job.
    if (review!=null && review!=snapshot.Sha) revisions.Get(review);
    diagnostics.Observe();
    return snapshot.Status(sha,details,path,preview,serverId,(int)uptime.Elapsed.TotalSeconds,revisions.Monitor,
        options.Demo ? null : reviews.Origin,main);
});

using var cache = new MemoryCache(new MemoryCacheOptions { SizeLimit=80_000 });
using var slots = new SemaphoreSlim(2);
async Task<string[]> DocumentPaths(string sha,CancellationToken token)
{
    if (cache.TryGetValue(sha,out string[]? cached)) return cached!;
    await slots.WaitAsync(token);
    try
    {
        if (cache.TryGetValue(sha,out cached)) return cached!;
        var paths=await Task.Run(()=>git.DocumentFiles(sha).Where(options.InScope).ToArray(),token);
        return cache.Set(sha,paths,new MemoryCacheEntryOptions().SetSize(paths.Length+1));
    }
    finally { slots.Release(); }
}
app.MapGet("/api/documents",async (string sha,CancellationToken token)=>
{
    if(ForSha(sha)?.Sha!=sha)return Results.Conflict();
    return Results.Ok(await DocumentPaths(sha,token));
});
app.MapGet("/api/markdown",async (string sha,CancellationToken token)=>
{
    if(ForSha(sha)?.Sha!=sha)return Results.Conflict();
    return Results.Ok((await DocumentPaths(sha,token)).Where(GitSource.IsMarkdown));
});
MarkdownAssets.Map(app,git,options,sha=>ForSha(sha)?.Sha==sha,slots);
using var blameSlots = new SemaphoreSlim(2);
async Task<List<Annotation>> Blame(string sha, string path, CancellationToken token)
{
    var key = (sha,path);
    if (cache.TryGetValue(key,out List<Annotation>? cached)) return cached!;
    using var timeout=CancellationTokenSource.CreateLinkedTokenSource(token);
    timeout.CancelAfter(TimeSpan.FromSeconds(45));
    await blameSlots.WaitAsync(timeout.Token);
    try
    {
        if (cache.TryGetValue(key,out cached)) return cached!;
        var rows = await Task.Run(() => git.Blame(sha,path,timeout.Token),timeout.Token);
        return cache.Set(key,rows,new MemoryCacheEntryOptions().SetSize(rows.Count+1));
    }
    finally { blameSlots.Release(); }
}

async Task<IResult> ReviewText(string sha,string path,bool withBlame,bool blameOnly,CancellationToken token)
{
    if (!GitSource.ValidFilePath(path) || path.EndsWith(".cs",StringComparison.OrdinalIgnoreCase) || !options.InScope(path))
        return Results.NotFound();
    if (ForSha(sha)?.Current is { DocumentsOnly:true } docs && docs.Files.TryGetValue(path,out var document))
    {
        var annotations=withBlame ? await Blame(sha,path,token) : [];
        if (blameOnly) return Results.Ok(annotations);
        return Results.Ok(new { path, plainText=true, lines=document.Lines, blame=annotations,
            tokens=Array.Empty<object>(), members=Array.Empty<object>() });
    }
    (int Status,string? Text) result;
    await slots.WaitAsync(token);
    try { result=await Task.Run(()=>git.ReviewText(sha,path,options.MaxKiB),token); }
    finally { slots.Release(); }
    if (result.Text==null) return Results.StatusCode(result.Status);
    var rows=withBlame ? await Blame(sha,path,token) : [];
    if (blameOnly) return Results.Ok(rows);
    return Results.Ok(new { path, plainText=true, lines=result.Text.Split('\n'), blame=rows,
        tokens=Array.Empty<object>(), members=Array.Empty<object>() });
}

app.MapGet("/api/blame", async (string path, string sha, CancellationToken token) =>
{
    var snapshot=ForSha(sha);
    var pending=snapshot?.Preview;
    var data=snapshot?.Current;
    if (sha != (data?.Sha ?? pending?.Sha)) return Results.Conflict();
    if (!(data?.Files.ContainsKey(path) ?? pending!.Blobs.ContainsKey(path)))
        return await ReviewText(sha,path,true,true,token);
    return Results.Ok(await Blame(sha,path,token));
});
app.MapGet("/api/assemblies", (string sha) =>
{
    var data = ForSha(sha)?.Current;
    if (data == null || sha != data.Sha) return Results.Conflict();
    return data.Unity == null ? Results.NotFound() : Results.Ok(data.Unity.Details);
});
app.MapPost("/api/assembly-owners", (HttpRequest request, string sha, string[] paths) =>
{
    if (!LocalSession.Valid(request,serverId)) return Results.StatusCode(403);
    if (paths.Length>1000 || paths.Any(p=>string.IsNullOrEmpty(p) || !GitSource.ValidFilePath(p)))
        return Results.BadRequest();
    var data=ForSha(sha)?.Current;
    if (data==null || data.Sha!=sha) return Results.Conflict();
    if (data.Unity is not {} unity) return Results.NotFound();
    // Ownership and dependencies must always come from the same indexed tree.
    var owners=paths.Select(p=>data.Files.ContainsKey(p) || GitSource.IsAssemblyFile(p)
        ? unity.Owner(p) : null).ToArray();
    return Results.Ok(new {sha,owners});
});
app.MapGet("/api/file", async (string path, string sha, bool? blame, CancellationToken token) =>
{
    var snapshot=ForSha(sha);
    var pending=snapshot?.Preview;
    var data=snapshot?.Current;
    if (sha != (data?.Sha ?? pending?.Sha)) return Results.Conflict();
    if (!path.EndsWith(".cs",StringComparison.OrdinalIgnoreCase))
        return await ReviewText(sha,path,blame==true,false,token);
    if (data == null && sha==pending?.Sha)
    {
        if (!pending.Blobs.ContainsKey(path)) return Results.NotFound();
        var rows = blame==true ? await Blame(sha,path,token) : [];
        await slots.WaitAsync(token);
        try { return Results.Ok(await Task.Run(()=>pending.Read(path,rows),token)); }
        finally { slots.Release(); }
    }
    if (data == null || sha != data.Sha) return Results.Conflict();
    if (!data.Files.TryGetValue(path, out var file)) return Results.NotFound();
    var annotations = (blame ?? options.Demo) ? await Blame(sha,path,token) : [];
    var tokens=data.Tokens(file);
    var signatures=new Dictionary<int,string>();
    foreach (var row in tokens)
    {
        if (row==null) continue;
        foreach (var piece in row)
            if (piece is { Style:"method",Hint:>0,Id:int id } && file.Hints[piece.Hint-1].Signature==null)
                signatures.TryAdd(id,data.Symbols[id].Signature);
    }
    return Results.Ok(new { file.Path,assembly=data.Unity?.Owner(path),file.Lines,file.Hints,signatures,tokens,blame=annotations,
        members=data.Members(file) });
});
app.MapGet("/api/symbol/{id:int}", (int id, string sha) =>
{
    var data = ForSha(sha)?.Current;
    if (data == null || sha != data.Sha) return Results.Conflict();
    return (uint)id < data.Symbols.Count ? Results.Ok(data.Symbol(id)) : Results.NotFound();
});
app.MapGet("/api/search", async (string q, string scope, string sha,CancellationToken token) =>
{
    var snapshot=ForSha(sha);
    var pending=snapshot?.Preview;
    var data=snapshot?.Current;
    if (sha!=(data?.Sha??pending?.Sha)) return Results.Conflict();
    var hits=(data?.Search(q,scope)??pending!.Search(q,scope)).Take(100).ToList();
    q=q.Trim();
    if (q.Length>0 && !(data?.DocumentsOnly??pending?.DocumentsOnly??false) && scope is "all" or "files")
    {
        bool preferDocs=GitSource.IsAssemblyFile(q)||GitSource.IsMarkdown(q)||
            q.Contains("readme",StringComparison.OrdinalIgnoreCase)||q.Contains('/');
        var docs=(await DocumentPaths(sha,token))
            .Where(p=>p.Contains(q,StringComparison.OrdinalIgnoreCase))
            .OrderByDescending(p=>Path.GetFileName(p).StartsWith(q,StringComparison.OrdinalIgnoreCase))
            .Take(preferDocs||scope=="files"?100:30).Select(p=>new Hit(p,1,1,"",Path.GetFileName(p),"File",null,0));
        hits.InsertRange(preferDocs?0:Math.Min(6,hits.Count),docs);
    }
    return Results.Ok(hits.Take(100));
});

reviews.Map(app,git,sha=>ForSha(sha)?.Sha==sha,serverId,revisions,
    sha=>ForSha(sha)?.Current?.Unity,diagnostics.Record);

async Task Watch(CancellationToken token)
{
    long interval=options.AutoFetch*1000L;
    long nextFetch=interval==0?long.MaxValue:Environment.TickCount64+interval;
    do
    {
        try
        {
            if (Environment.TickCount64>=nextFetch)
            {
                await updates.Fetch(false,token);
                nextFetch=Environment.TickCount64+interval;
            }
            var selected=updates.Selection();
            string next = git.Resolve(selected.Ref);
            if (main.Current?.Sha != next)
            {
                await builds.WaitAsync(token);
                try
                {
                    diagnostics.Record(DiagnosticReport.EventKind.IndexStarted);
                    if (selected!=updates.Selection()) continue;
                    main.Publish(next,branchName:selected.Branch);
                    diagnostics.Record(DiagnosticReport.EventKind.IndexReady);
                }
                finally { builds.Release(); }
            }
            else
            {
                main.Rename(selected.Branch);
                if (main.Failure!=null) main.Fail(null);
            }
        }
        catch (Exception) when (token.IsCancellationRequested) { return; }
        catch (Exception ex)
        {
            main.Fail(ex.Message);
            diagnostics.Record(DiagnosticReport.EventKind.IndexFailed,ex);
            app.Logger.LogError(ex,"Indexing failed");
        }
        long watch=options.Watch==0?long.MaxValue:options.Watch*1000L;
        long delay=Math.Max(1,Math.Min(watch,nextFetch-Environment.TickCount64));
        await retryIndex.WaitAsync(options.Watch==0 && interval==0 ? Timeout.Infinite : (int)delay,token);
    } while (!token.IsCancellationRequested);
}
app.Lifetime.ApplicationStarted.Register(() =>
{
    if (options.Desktop)
    {
        string listening=app.Urls.Single(url=>url.StartsWith("http://127.0.0.1:",StringComparison.Ordinal));
        Desktop.Protocol.WriteLine("CODEATLAS_READY "+listening);
    }
    else Console.WriteLine($"CodeAtlas: {address} · indexing {git.Name} ({options.Ref})");
    diagnostics.Record(DiagnosticReport.EventKind.Started);
    if (options.Desktop) _=Task.Run(()=>diagnostics.Sample(app.Lifetime.ApplicationStopping));
    _ = Task.Run(()=>Watch(app.Lifetime.ApplicationStopping));
    if (options.WatchPrs>0) _ = Task.Run(()=>revisions.Watch(reviews));
});
if (options.Desktop)
{
    var launcher=new Thread(()=>Desktop.StopOnStdinClose(app.Lifetime)) { IsBackground=true,Name="Desktop launcher stdin" };
    launcher.Start();
}
try { app.Run(); }
catch (Exception ex) when (options.Desktop && ex is not OutOfMemoryException)
{
    diagnostics.Record(DiagnosticReport.EventKind.ServerFailed,ex);
    throw;
}

static class LocalSession
{
    public static bool Valid(HttpRequest request,string serverId) =>
        request.HasJsonContentType() && request.Headers["X-CodeAtlas-Session"]==serverId &&
        request.Headers.Origin==$"{request.Scheme}://{request.Host}";
}

record Stage(int Number, int Done, int Total, int Lines, int Symbols, int Errors, int Skipped, long Links=0)
{
    public bool CheckingDiagnostics { get; init; }
    public bool Partial { get; init; }
    // Count file passes, not elapsed time. Reserve the last percent for publication.
    public double Overall(bool textOnly) => Number switch
    {
        -1 => 0, 3 => 100, 4 => 99,
        _ => Math.Round(99.0 * (Number + (Total == 0 ? 0 : (double)Done / Total)) / (textOnly ? 1 : 3),1)
    };
    public string Label => Number switch { -1=>"Opening snapshot", 0 when Partial=>"Preparing changes", 0=>"Reading Git", 1=>"Declarations",
        2 when CheckingDiagnostics=>"Checking diagnostics", 2=>"References", 4=>"Saving snapshot", _=>"Indexed" };
}
