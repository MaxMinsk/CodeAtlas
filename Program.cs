using System.Diagnostics;
using Microsoft.Extensions.Caching.Memory;

if (args.Contains("--help") || args.Contains("-h"))
{
    Console.WriteLine(Options.Help);
    return;
}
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

string address = $"http://127.0.0.1:{options.Port}";
var uptime = Stopwatch.StartNew();
string serverId = Guid.NewGuid().ToString("N");
var main = new IndexSession(git,options,initial,options.Ref!,address);
if (options.Benchmark)
{
    try { main.Publish(initial); }
    catch (Exception ex) { Console.Error.WriteLine(ex.Message); Environment.ExitCode = 1; }
    return;
}

var builder = WebApplication.CreateBuilder();
builder.Logging.SetMinimumLevel(LogLevel.Warning);
builder.WebHost.UseUrls(address);
var app = builder.Build();
app.Use(async (context,next) =>
{
    if (context.Request.Host.Host is not ("127.0.0.1" or "localhost"))
    {
        context.Response.StatusCode = 400;
        return;
    }
    context.Response.Headers.CacheControl = "no-store";
    context.Response.Headers["Content-Security-Policy"] = "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; object-src 'none'";
    await next();
});
app.UseDefaultFiles();
app.UseStaticFiles();
var reviews = new ReviewHub(git,options);
if (options.WatchPrs>0 && reviews.Origin==null)
{
    Console.Error.WriteLine("--watch-prs requires a GitHub origin in this repository.");
    Environment.ExitCode=2;
    return;
}
var builds = new SemaphoreSlim(1);
var revisions = new ReviewIndex(git,options,main,address,builds,reviews.Origin,app.Lifetime.ApplicationStopping);
IndexSession? ForSha(string sha) => main.Sha==sha ? main : revisions.Get(sha);
app.MapGet("/api/status", (string? sha, bool? details, string? path, bool? preview, string? revision) =>
{
    var snapshot=string.IsNullOrEmpty(revision) ? main : ForSha(revision);
    if (snapshot==null) return Results.StatusCode(410);
    return snapshot.Status(sha,details,path,preview,serverId,(int)uptime.Elapsed.TotalSeconds,revisions.Monitor);
});

using var cache = new MemoryCache(new MemoryCacheOptions { SizeLimit=80_000 });
using var slots = new SemaphoreSlim(2);
async Task<List<Annotation>> Blame(string sha, string path, CancellationToken token)
{
    var key = (sha,path);
    if (cache.TryGetValue(key,out List<Annotation>? cached)) return cached!;
    await slots.WaitAsync(token);
    try
    {
        if (cache.TryGetValue(key,out cached)) return cached!;
        var rows = await Task.Run(() => git.Blame(sha,path),token);
        return cache.Set(key,rows,new MemoryCacheEntryOptions().SetSize(rows.Count+1));
    }
    finally { slots.Release(); }
}

async Task<IResult> ReviewText(string sha,string path,bool withBlame,bool blameOnly,CancellationToken token)
{
    if (path.EndsWith(".cs",StringComparison.OrdinalIgnoreCase) || !options.InScope(path))
        return Results.NotFound();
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
    return Results.Ok(new { file.Path,assembly=data.Unity?.Owner(path),file.Lines,file.Tokens,blame=annotations,
        members=file.Members.Select(id=>data.Symbols[id])
            .Select(s => new { s.Declaration, count=s.Usages.Count, implementations=s.Implementations.Count }) });
});
app.MapGet("/api/symbol/{id:int}", (int id, string sha) =>
{
    var data = ForSha(sha)?.Current;
    if (data == null || sha != data.Sha) return Results.Conflict();
    return (uint)id < data.Symbols.Count ? Results.Ok(data.Symbols[id]) : Results.NotFound();
});
app.MapGet("/api/search", (string q, string scope, string sha) =>
{
    var snapshot=ForSha(sha);
    var pending=snapshot?.Preview;
    var data=snapshot?.Current;
    if (data==null && sha==pending?.Sha) return Results.Ok(pending.Search(q,scope));
    if (data == null || sha != data.Sha) return Results.Conflict();
    return Results.Ok(data.Search(q,scope).Take(100).ToArray());
});

reviews.Map(app,git,sha=>ForSha(sha)?.Sha==sha,serverId,revisions);

async Task Watch(CancellationToken token)
{
    do
    {
        try
        {
            string next = git.Resolve(options.Ref!);
            if (main.Current?.Sha != next)
            {
                await builds.WaitAsync(token);
                try { main.Publish(next); }
                finally { builds.Release(); }
            }
            else if (main.Failure!=null) main.Fail(null);
        }
        catch (Exception ex)
        {
            main.Fail(ex.Message);
            app.Logger.LogError(ex,"Indexing failed");
        }
        if (options.Watch == 0) break;
        await Task.Delay(TimeSpan.FromSeconds(options.Watch),token);
    } while (!token.IsCancellationRequested);
}
app.Lifetime.ApplicationStarted.Register(() =>
{
    Console.WriteLine($"CodeAtlas: {address} · indexing {git.Name} ({options.Ref})");
    _ = Task.Run(()=>Watch(app.Lifetime.ApplicationStopping));
    if (options.WatchPrs>0) _ = Task.Run(()=>revisions.Watch(reviews));
});
app.Run();

record Stage(int Number, int Done, int Total, int Lines, int Symbols, int Errors, int Skipped, long Links=0)
{
    // Count file passes, not elapsed time. Reserve the last percent for publication.
    public double Overall(bool textOnly) => Number switch
    {
        -1 => 0, 3 => 100, 4 => 99,
        _ => Math.Round(99.0 * (Number + (Total == 0 ? 0 : (double)Done / Total)) / (textOnly ? 1 : 3),1)
    };
    public string Label => Number switch { -1=>"Opening snapshot", 0=>"Reading Git", 1=>"Declarations",
        2=>"References", 4=>"Saving snapshot", _=>"Indexed" };
}
