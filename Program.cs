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
Stage stage = new(-1,0,0,0,0,0,0);
CacheStatus disk = new(options.NoCache?"disabled":"checking");
ErrorSummary diagnostics = new();
string? failed = null;
CodeIndex? current = null;
IndexPreview? browsing = null;
var uptime = Stopwatch.StartNew();
string serverId = Guid.NewGuid().ToString("N");
var elapsed = new Stopwatch();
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

void Publish(string sha)
{
    Volatile.Write(ref target,sha);
    Volatile.Write(ref diagnostics,new ErrorSummary());
    Volatile.Write(ref failed,null);
    elapsed.Restart();
    Volatile.Write(ref disk,new CacheStatus(options.NoCache?"disabled":"checking"));
    Progress(new(-1,0,0,0,0,0,0));
    Console.WriteLine($"{git.Name} · {options.Ref} · {sha[..7]}");
    var unity = options.Unity ? new UnityGraph(git,sha,options) : null;
    IndexPreview? preview = null;
    if (!options.Benchmark && !options.Demo && Volatile.Read(ref current)==null)
    {
        preview=new IndexPreview(git,options,sha,unity);
        if (preview.Blobs.Count>0) Volatile.Write(ref browsing,preview);
    }
    SnapshotStore? store = null;
    CodeIndex? next = null;
    if (!options.NoCache)
    {
        try
        {
            store = new SnapshotStore(git,options,sha,unity);
            next = store.Load(out long bytes);
            Volatile.Write(ref disk,next == null ? new CacheStatus("miss") : new CacheStatus("hit",bytes));
        }
        catch (Exception ex) when (ex is IOException or InvalidDataException or UnauthorizedAccessException or ArgumentException or FormatException)
        {
            Console.Error.WriteLine("Cache read failed, rebuilding: "+ex.Message);
            Volatile.Write(ref disk,new CacheStatus("miss",0,"Could not load snapshot. Rebuilding from Git."));
        }
    }
    if (next == null)
    {
        if (unity != null)
        {
            try
            {
                // Reuse only an identical analysis profile. With disk caching disabled,
                // explicitly supplied DLLs can change between watch ticks.
                var previous = Volatile.Read(ref current);
                if (previous == null || previous.Profile != store?.Profile ||
                    previous.Unity?.ProfileKey != unity.ProfileKey || (store==null && options.Libraries.Count>0))
                    previous = store?.Previous();
                if (previous != null)
                    next = CodeIndex.Update(git,sha,options,unity,previous,Progress,diagnostics,preview);
            }
            catch (Exception ex) when (ex is not OutOfMemoryException)
            {
                Console.Error.WriteLine("Incremental update failed, retrying full index: "+ex.Message);
                Volatile.Write(ref diagnostics,new ErrorSummary());
            }
            if (next==null && unity.ActiveNames.Length>0) unity=new UnityGraph(git,sha,options);
        }
        next ??= CodeIndex.Build(git,sha,options,unity,Progress,diagnostics,preview);
        if (unity!=null) next.Incremental ??= new("full",unity.ActiveNames.Length,0);
        if (store!=null && next.Incremental?.Mode=="unchanged")
            Volatile.Write(ref disk,new CacheStatus("reused"));
        else if (store != null)
        {
            Progress(new(4,next.Files.Count,next.Files.Count,next.LineCount,next.Symbols.Count,next.Errors,next.Skipped,next.References));
            try
            {
                Volatile.Write(ref disk,new CacheStatus("saved",store.Save(next)));
            }
            catch (Exception ex) when (ex is IOException or InvalidDataException or UnauthorizedAccessException)
            {
                Console.Error.WriteLine("Cache write failed: "+ex.Message);
                Volatile.Write(ref disk,new CacheStatus("unavailable",0,"Snapshot write failed. Serving from memory."));
            }
        }
    }
    else if (unity != null)
    {
        unity.CountFiles(next.Files.Keys);
        next.Incremental=new("hit",0,unity.ActiveNames.Length);
    }
    next.Preview = null;
    next.Profile = store?.Profile;
    next.Unity = unity;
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
    Volatile.Write(ref current,next);
    Volatile.Write(ref browsing,null);
    if (!options.Benchmark) Console.WriteLine($"Ready: {address}");
}
if (options.Benchmark)
{
    try { Publish(initial); }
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
app.MapGet("/api/status", (string? sha, bool? details, string? path, bool? preview) =>
{
    var pending=Volatile.Read(ref browsing);
    var data = Volatile.Read(ref current);
    var error = Volatile.Read(ref failed);
    var progress = Volatile.Read(ref stage);
    var stats = new {
        progress, overall=progress.Overall(options.TextOnly), target=Volatile.Read(ref target), busy=elapsed.IsRunning,
        elapsed=Math.Round(elapsed.Elapsed.TotalSeconds,1), uptime=(int)uptime.Elapsed.TotalSeconds,
        memory=SampleMemory(), peak=Volatile.Read(ref peak), managed=GC.GetTotalMemory(false)/1048576,
        serverId, incremental=data?.Incremental, unityMode=options.Unity, unityPack=data?.Unity?.UsesPack, unity=data?.Unity?.Summary,
        fileScanned=path!=null && pending?.Scanned(path)==true, name=git.Name, branch=options.Ref, options.Watch, options.TextOnly, options.Demo,
        lastIndexed=data?.Indexed, indexedFiles=data?.Files.Count, indexedSeconds=data?.Seconds,
        references=data?.References, error, cache=Volatile.Read(ref disk),
        diagnostics=details==true ? (progress.Number==3 ? data?.Diagnostics : Volatile.Read(ref diagnostics).Snapshot()) : null
    };
    if (data == null && pending != null)
    {
        if (sha==pending.Sha) return Results.Ok(new { ready=false, preview=true, pending.Sha, stats });
        return Results.Ok(new { ready=false, preview=true, pending.Sha, files=pending.Blobs.Keys, pending.History, stats });
    }
    if (data == null) return Results.Ok(new { ready=false, stats });
    if (sha == data.Sha && preview!=true) return Results.Ok(new { ready=true, data.Sha, stats });
    return Results.Ok(new { ready=true, data.Sha, files=data.Files.Keys, data.History, stats });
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

app.MapGet("/api/blame", async (string path, string sha, CancellationToken token) =>
{
    var pending=Volatile.Read(ref browsing);
    var data = Volatile.Read(ref current);
    if (sha != (data?.Sha ?? pending?.Sha)) return Results.Conflict();
    if (!(data?.Files.ContainsKey(path) ?? pending!.Blobs.ContainsKey(path))) return Results.NotFound();
    return Results.Ok(await Blame(sha,path,token));
});
app.MapGet("/api/assemblies", (string sha) =>
{
    var data = Volatile.Read(ref current);
    if (data == null || sha != data.Sha) return Results.Conflict();
    return data.Unity == null ? Results.NotFound() : Results.Ok(data.Unity.Details);
});
app.MapGet("/api/file", async (string path, string sha, bool? blame, CancellationToken token) =>
{
    var pending=Volatile.Read(ref browsing);
    var data = Volatile.Read(ref current);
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
    var data = Volatile.Read(ref current);
    if (data == null || sha != data.Sha) return Results.Conflict();
    return (uint)id < data.Symbols.Count ? Results.Ok(data.Symbols[id]) : Results.NotFound();
});
app.MapGet("/api/search", (string q, string scope, string sha) =>
{
    var pending=Volatile.Read(ref browsing);
    var data = Volatile.Read(ref current);
    if (data==null && sha==pending?.Sha) return Results.Ok(pending.Search(q,scope));
    if (data == null || sha != data.Sha) return Results.Conflict();
    return Results.Ok(data.Search(q,scope).Take(100).ToArray());
});

new ReviewHub(git,options).Map(app,git,()=>Volatile.Read(ref current)?.Sha ?? Volatile.Read(ref browsing)?.Sha,serverId);

async Task Watch(CancellationToken token)
{
    do
    {
        try
        {
            string next = git.Resolve(options.Ref!);
            if (current?.Sha != next) Publish(next);
            Volatile.Write(ref failed,null);
        }
        catch (Exception ex)
        {
            elapsed.Stop();
            Volatile.Write(ref failed,ex.Message);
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
