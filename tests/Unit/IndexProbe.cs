using System.Diagnostics;
using System.Security.Cryptography;
using System.Text.Json;

// Keep the structural comparison outside the measured interval. Only aggregate
// counts and a digest leave the process, never source text or private paths.
internal static class IndexProbe
{
    public static void Run(string[] args)
    {
        var options = Options.Parse(["--benchmark", "--offline", "--no-cache", ..args]);
        var git = GitSource.Open(options, Directory.GetCurrentDirectory());
        string sha = git.Resolve(options.Ref!);
        var session = new IndexSession(git, options, sha, options.Ref!, "benchmark");
        using var process = Process.GetCurrentProcess();
        var cpu = process.TotalProcessorTime;
        var clock = Stopwatch.StartNew();
        session.Publish(sha);
        clock.Stop();
        process.Refresh();
        var data = session.Current!;
        var metrics = new
        {
            sha, ms = clock.ElapsedMilliseconds, cpuMs = (long)(process.TotalProcessorTime - cpu).TotalMilliseconds,
            peakMiB = process.PeakWorkingSet64 / 1048576,
            files = data.Files.Count, symbols = data.Symbols.Count,
            data.LineCount, data.References, data.Errors, data.Skipped, session.Timings
        };
        Console.WriteLine("INDEX_PROBE " + JsonSerializer.Serialize(new {
            metrics, digest = Digest(data),
            calls = data.Symbols.Sum(s => (long)s.Calls.Count),
            implementations = data.Symbols.Sum(s => (long)s.Implementations.Count)
        }));
    }

    public static string Digest(CodeIndex data)
    {
        using var hash = SHA256.Create();
        using (var stream = new CryptoStream(Stream.Null, hash, CryptoStreamMode.Write))
        {
            JsonSerializer.Serialize(stream, data.Symbols);
            JsonSerializer.Serialize(stream, data.Files.Values);
            JsonSerializer.Serialize(stream, data.Diagnostics);
        }
        return Convert.ToHexStringLower(hash.Hash!);
    }
}
