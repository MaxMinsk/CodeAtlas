var builder = WebApplication.CreateBuilder(args);
builder.WebHost.UseUrls("http://127.0.0.1:5187");
var app = builder.Build();

var root = app.Environment.ContentRootPath;
var git = new DemoGit(Path.Combine(root, ".atlas", "Starfall"));
git.Seed(Path.Combine(root,"Sample"));
string Head() => git.Run("rev-parse", "refs/heads/develop").Trim();
var current = CodeIndex.Build(git,Head());
string? failed = null;

app.UseDefaultFiles();
app.UseStaticFiles();
app.MapGet("/api/status", () =>
{
    var data = Volatile.Read(ref current);
    return new { data.Sha, data.Indexed, files = data.Files.Keys, data.History,
        symbols = data.Symbols.Count, error = Volatile.Read(ref failed) };
});
app.MapGet("/api/file", (string path, string sha) =>
{
    var data = Volatile.Read(ref current);
    if (sha != data.Sha) return Results.Conflict();
    if (!data.Files.TryGetValue(path, out var file)) return Results.NotFound();
    return Results.Ok(new { file.Path, file.Lines, file.Tokens, file.Blame,
        members = data.Symbols.Where(s => s.Declaration.File == path && s.Kind is not ("Parameter" or "Local"))
            .Select(s => new { s.Declaration, count = s.Usages.Count, implementations = s.Implementations.Count }) });
});
app.MapGet("/api/symbol/{id:int}", (int id, string sha) =>
{
    var data = Volatile.Read(ref current);
    if (sha != data.Sha) return Results.Conflict();
    return (uint)id < data.Symbols.Count ? Results.Ok(data.Symbols[id]) : Results.NotFound();
});
app.MapGet("/api/search", (string q, string scope, string sha) =>
{
    var data = Volatile.Read(ref current);
    if (sha != data.Sha) return Results.Conflict();
    return Results.Ok(data.Search(q,scope).Take(100).ToArray());
});

async Task Watch(CancellationToken cancellation)
{
    using var timer = new PeriodicTimer(TimeSpan.FromSeconds(15));
    while (await timer.WaitForNextTickAsync(cancellation))
    {
        try
        {
            string next = Head();
            if (next != current.Sha)
                Volatile.Write(ref current,CodeIndex.Build(git,next));
            Volatile.Write(ref failed,null);
        }
        catch (Exception ex)
        {
            Volatile.Write(ref failed,"Update failed");
            app.Logger.LogError(ex, "Keeping the last successful index");
        }
    }
}
_ = Watch(app.Lifetime.ApplicationStopping);
app.Run();
