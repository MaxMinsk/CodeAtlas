using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

sealed class ReviewObjects
{
    private static readonly Regex Origin = new(
        @"\A(?:https://(?:[a-z0-9][a-z0-9-]{0,38}@)?github\.com/|ssh://git@github\.com/|git@github\.com:)(?<repo>[a-z0-9-]+/[a-z0-9_.-]+)\z",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    private readonly GitSource source;
    private readonly string expectedRepo;
    private readonly string cache;

    public ReviewObjects(GitSource source, string cacheRoot, string expectedRepo)
    {
        if (!ReviewHub.ValidRepository(expectedRepo)) throw new ArgumentException("Invalid GitHub repository.", nameof(expectedRepo));
        this.source = source;
        this.expectedRepo = expectedRepo;
        var key = Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(source.Root + "\0" + expectedRepo.ToLowerInvariant())));
        cache = Path.GetFullPath(Path.Combine(cacheRoot, "review-objects", key));
        ObjectsDirectory = Path.Combine(cache, "objects");
    }

    public string ObjectsDirectory { get; }

    public async Task<string> Fetch(int number, CancellationToken token)
    {
        if (number <= 0) throw new ArgumentException("Invalid pull request number.", nameof(number));
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
        timeout.CancelAfter(TimeSpan.FromSeconds(45));
        var active = timeout.Token;
        try
        {
            string origin = await ReadOrigin(active);
            string sourceObjects = (await Git(source.Root, active, "rev-parse", "--path-format=absolute", "--git-path", "objects")).TrimEnd('\r', '\n');
            string format = (await Git(source.Root, active, "rev-parse", "--show-object-format")).Trim();
            if (!Path.IsPathFullyQualified(sourceObjects) || sourceObjects.Contains('\r') || sourceObjects.Contains('\n') ||
                format is not ("sha1" or "sha256"))
                throw new ReviewException(502, "Git could not locate the source object database.");

            string canonicalCache = ResolveDirectory(cache);
            if (Within(canonicalCache, ResolveDirectory(source.Root)) || Within(canonicalCache, ResolveDirectory(Path.GetDirectoryName(sourceObjects)!)))
                throw new ReviewException(409, "The pull request object cache must be outside the source repository.");

            Directory.CreateDirectory(cache);
            await using var gate = await OpenLock(active);
            if (!File.Exists(Path.Combine(cache, "HEAD")))
                await Git(cache, active, "init", "--bare", "--quiet", "--template=", "--object-format=" + format);

            string alternate = Path.Combine(ObjectsDirectory, "info", "alternates");
            Directory.CreateDirectory(Path.GetDirectoryName(alternate)!);
            string contents = (OperatingSystem.IsWindows() ? sourceObjects.Replace('\\', '/') : sourceObjects) + "\n";
            if (!File.Exists(alternate))
            {
                string temporary = alternate + "." + Guid.NewGuid().ToString("N");
                try
                {
                    await File.WriteAllTextAsync(temporary, contents, active);
                    File.Move(temporary, alternate);
                }
                finally { File.Delete(temporary); }
            }
            else if (await File.ReadAllTextAsync(alternate, active) != contents)
                throw new ReviewException(409, "The pull request object cache is associated with a different object database.");

            // Resolve credential-aware Git config offline and reject URL rewrites before any network command.
            string url = (await Git(cache, active, "ls-remote", "--get-url", "--", origin)).TrimEnd('\r', '\n');
            if (!string.Equals(url, origin, StringComparison.Ordinal))
                throw new ReviewException(409, "Git URL rewriting changed the validated GitHub origin.");

            string pull = number.ToString(CultureInfo.InvariantCulture);
            string localRef = "refs/codeatlas/pull/" + pull;
            string[] fetch = ["fetch", "--quiet", "--atomic", "--no-tags", "--no-recurse-submodules",
                "--no-write-fetch-head", "--no-auto-maintenance", "--no-prune", "--no-prune-tags", "--", url,
                "+refs/pull/" + pull + "/head:" + localRef];
            if (url.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
                fetch = ["-c", $"http.{url}.followRedirects=false", "-c", $"http.{url}.sslVerify=true", ..fetch];
            await Git(cache, active, fetch);
            string sha = (await Git(cache, active, "rev-parse", "--verify", "--end-of-options", localRef + "^{commit}")).Trim();
            if (sha.Length != (format == "sha1" ? 40 : 64) || !sha.All(char.IsAsciiHexDigit))
                throw new ReviewException(502, "Git returned an invalid pull request object ID.");
            return sha;
        }
        catch (OperationCanceledException)
        {
            token.ThrowIfCancellationRequested();
            throw new ReviewException(504, "The pull request object fetch timed out.");
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or Win32Exception)
        {
            throw new ReviewException(502, "The pull request object cache is unavailable.");
        }
    }

    private async Task<string> ReadOrigin(CancellationToken token)
    {
        string fields = await Git(source.Root, token, "config", "--local", "--no-includes", "--null", "--get-all", "remote.origin.url");
        if (!fields.EndsWith('\0') || fields.IndexOf('\0') != fields.Length - 1)
            throw new ReviewException(409, "The source repository must have a single GitHub origin.");
        string url = fields[..^1];
        var match = Origin.Match(url);
        string path = match.Groups["repo"].Value;
        if (!match.Success || !(path.Equals(expectedRepo, StringComparison.OrdinalIgnoreCase) ||
            path.Equals(expectedRepo + ".git", StringComparison.OrdinalIgnoreCase)))
            throw new ReviewException(409, "The source origin does not match the selected GitHub repository.");
        return url;
    }

    private async Task<FileStream> OpenLock(CancellationToken token)
    {
        string file = Path.Combine(cache, "codeatlas-fetch.lock");
        while (true)
        {
            token.ThrowIfCancellationRequested();
            try { return new FileStream(file, FileMode.OpenOrCreate, FileAccess.Write, FileShare.None); }
            catch (IOException) { await Task.Delay(100, token); }
        }
    }

    private static bool Within(string path, string parent)
    {
        string relative = Path.GetRelativePath(parent, path);
        return relative != ".." && !relative.StartsWith(".." + Path.DirectorySeparatorChar, StringComparison.Ordinal) && !Path.IsPathRooted(relative);
    }

    private static string ResolveDirectory(string path)
    {
        string resolved = Path.GetPathRoot(path)!;
        foreach (string name in path[resolved.Length..].Split(Path.DirectorySeparatorChar, StringSplitOptions.RemoveEmptyEntries))
        {
            resolved = Path.Combine(resolved, name);
            if (Directory.Exists(resolved) && new DirectoryInfo(resolved).ResolveLinkTarget(true) is { } target)
                resolved = target.FullName;
        }
        return resolved;
    }

    private async Task<string> Git(string directory, CancellationToken token, params string[] args)
    {
        token.ThrowIfCancellationRequested();
        var info = new ProcessStartInfo("git") {
            WorkingDirectory = directory, UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8
        };
        foreach (string key in info.Environment.Keys.Where(k => k.StartsWith("GIT_", StringComparison.OrdinalIgnoreCase) &&
            k.ToUpperInvariant() is not ("GIT_CONFIG_GLOBAL" or "GIT_CONFIG_SYSTEM" or "GIT_CONFIG_NOSYSTEM")).ToArray())
            info.Environment.Remove(key);
        info.Environment["GIT_TERMINAL_PROMPT"] = "0";
        info.Environment["GIT_OPTIONAL_LOCKS"] = "0";
        info.Environment["GIT_NO_LAZY_FETCH"] = "1";
        info.Environment["GIT_ALLOW_PROTOCOL"] = "https:ssh";
        info.Environment["GCM_INTERACTIVE"] = "never";
        info.Environment["SSH_ASKPASS_REQUIRE"] = "never";
        info.Environment["GIT_SSH_COMMAND"] = "ssh -F none -o BatchMode=yes -o StrictHostKeyChecking=yes";
        foreach (string arg in new[] { "-c", "core.hooksPath=" + Path.Combine(cache, "disabled-hooks"), "-c", "credential.interactive=false",
            "-c", "core.askPass=", "-c", "http.followRedirects=false", "-c", "http.sslVerify=true", "-c", "fetch.fsckObjects=true" }.Concat(args))
            info.ArgumentList.Add(arg);
        using var process = Process.Start(info)!;
        process.StandardInput.Close();
        var stderr = process.StandardError.BaseStream.CopyToAsync(Stream.Null, token);
        var stdout = ReadOutput(process.StandardOutput, token);
        try
        {
            await Task.WhenAll(process.WaitForExitAsync(token), stdout, stderr).WaitAsync(token);
            if (process.ExitCode != 0)
                throw new ReviewException(502, "Git could not read the pull request objects. Check GitHub access and Git credentials.");
            return stdout.Result;
        }
        finally
        {
            try { if (!process.HasExited) process.Kill(entireProcessTree: true); }
            catch (InvalidOperationException) when (process.HasExited) { }
        }
    }

    private static async Task<string> ReadOutput(StreamReader reader, CancellationToken token)
    {
        const int limit = 16384;
        var output = new StringBuilder();
        var buffer = new char[4096];
        int read;
        while ((read = await reader.ReadAsync(buffer.AsMemory(), token)) > 0)
            output.Append(buffer, 0, Math.Min(read, limit - output.Length));
        if (output.Length == limit) throw new ReviewException(502, "Git returned unexpected pull request metadata.");
        return output.ToString();
    }
}
