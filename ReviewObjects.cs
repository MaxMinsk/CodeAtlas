using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

// Only controlled labels and counters go to diagnostics. Never retain Git stderr.
record ReviewFetchStatus(DateTimeOffset Started,string Auth,string Transport,string Stage,
    bool Completed=false,string? Failure=null,int? ExitCode=null);

sealed class ReviewObjects
{
    private static readonly Regex Origin = new(
        @"\A(?:https://(?:[a-z0-9][a-z0-9_-]{0,38}@)?github\.com/|ssh://git@github\.com/|git@github\.com:)(?<repo>[a-z0-9-]+/[a-z0-9_.-]+)\z",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    private readonly GitSource source;
    private readonly string expectedRepo;
    private readonly string cache;

    public ReviewObjects(GitSource source, string cacheRoot, string expectedRepo)
    {
        if (!ReviewHub.ValidRepository(expectedRepo)) throw new ArgumentException("Invalid GitHub repository.", nameof(expectedRepo));
        this.source = source;
        this.expectedRepo = expectedRepo;
        var key = Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(source.IdentityRoot + "\0" + expectedRepo.ToLowerInvariant())));
        cache = Path.GetFullPath(Path.Combine(cacheRoot, "review-objects", key));
        ObjectsDirectory = Path.Combine(cache, "objects");
    }

    public string ObjectsDirectory { get; }
    private ReviewFetchStatus? status;
    public ReviewFetchStatus? Status => Volatile.Read(ref status);
    // ReviewIndex serializes all object requests, including background warmup.
    private void Report(ReviewFetchStatus next) => Volatile.Write(ref status,next);
    private void Stage(string stage) => Report(Status! with {Stage=stage});
    private void Fail(string reason,int? exit=null) =>
        Report(Status! with {Failure=reason,Completed=true,ExitCode=exit});

    public async Task Fetch(int number,string expectedSha,GithubReviews? provider,CancellationToken token)
    {
        if (number <= 0) throw new ArgumentException("Invalid pull request number.", nameof(number));
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
        timeout.CancelAfter(TimeSpan.FromMinutes(2));
        var active = timeout.Token;
        var mode=provider==null?"origin":await provider.AuthMode(active);
        if (mode=="anonymous") provider=null;
        Report(new(DateTimeOffset.UtcNow,provider==null?"origin":mode,"unknown","origin"));
        try
        {
            string origin = await ReadOrigin(active);
            // Only the provider that verified this PR head can supply GitHub
            // credentials. Git-only PRs continue to use the original transport.
            if (provider!=null) origin="https://github.com/"+expectedRepo+".git";
            Report(Status! with {Transport=origin.StartsWith("https://",StringComparison.OrdinalIgnoreCase)?"https":"ssh"});
            Stage("sourceObjects");
            string sourceObjects = (await Git(source.Root, active, "rev-parse", "--path-format=absolute", "--git-path", "objects")).TrimEnd('\r', '\n');
            string format = (await Git(source.Root, active, "rev-parse", "--show-object-format")).Trim();
            if (!Path.IsPathFullyQualified(sourceObjects) || sourceObjects.Contains('\r') || sourceObjects.Contains('\n') ||
                format is not ("sha1" or "sha256"))
                throw new ReviewException(502, "Git could not locate the source object database.");

            string canonicalCache = ResolveDirectory(cache);
            if (Within(canonicalCache, ResolveDirectory(source.Root)) || Within(canonicalCache, ResolveDirectory(Path.GetDirectoryName(sourceObjects)!)))
                throw new ReviewException(409, "The pull request object cache must be outside the source repository.");

            Stage("cache");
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
            Stage("validateUrl");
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
            Stage("fetch");
            await RunGit(cache,active,fetch,provider,url);
            Stage("verify");
            string sha = (await Git(cache, active, "rev-parse", "--verify", "--end-of-options", localRef + "^{commit}")).Trim();
            if (sha.Length != (format == "sha1" ? 40 : 64) || !sha.All(char.IsAsciiHexDigit))
                throw new ReviewException(502, "Git returned an invalid pull request object ID.");
            if (sha!=expectedSha)
            {
                Fail("headChanged");
                throw new ReviewException(409,"The PR head changed during fetch. Refresh the diff.");
            }
            Report(Status! with {Completed=true,ExitCode=0});
        }
        catch (ReviewException e)
        {
            if (Status?.Failure==null) Fail(e.Status==401?"authentication":"validation");
            throw;
        }
        catch (OperationCanceledException)
        {
            Fail(token.IsCancellationRequested?"canceled":"timeout");
            token.ThrowIfCancellationRequested();
            throw new ReviewException(504, "The pull request object fetch timed out.");
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or Win32Exception)
        {
            Fail(e is Win32Exception?"process":e is UnauthorizedAccessException?"accessDenied":"io");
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

    private Task<string> Git(string directory,CancellationToken token,params string[] args) =>
        RunGit(directory,token,args,null,null);

    private async Task<string> RunGit(string directory,CancellationToken token,string[] args,GithubReviews? provider,string? url)
    {
        token.ThrowIfCancellationRequested();
        var info = new ProcessStartInfo("git") {
            WorkingDirectory = directory, UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding=Encoding.UTF8
        };
        foreach (string key in info.Environment.Keys.Where(k => k.StartsWith("GIT_", StringComparison.OrdinalIgnoreCase) &&
            k.ToUpperInvariant() is not ("GIT_CONFIG_GLOBAL" or "GIT_CONFIG_SYSTEM" or "GIT_CONFIG_NOSYSTEM")).ToArray())
            info.Environment.Remove(key);
        info.Environment["GIT_TERMINAL_PROMPT"] = "0";
        info.Environment["LC_ALL"]="C";
        info.Environment.Remove("GH_DEBUG");
        info.Environment.Remove("CODEATLAS_REVIEW_AUTH");
        info.Environment["GIT_OPTIONAL_LOCKS"] = "0";
        info.Environment["GIT_NO_LAZY_FETCH"] = "1";
        info.Environment["GIT_ALLOW_PROTOCOL"] = "https:ssh";
        info.Environment["GCM_INTERACTIVE"] = "never";
        info.Environment["SSH_ASKPASS_REQUIRE"] = "never";
        info.Environment["GIT_SSH_COMMAND"] = "ssh -F none -o BatchMode=yes -o StrictHostKeyChecking=yes";
        foreach (string arg in new[] { "-c", "core.hooksPath=" + Path.Combine(cache, "disabled-hooks"), "-c", "credential.interactive=false",
            "-c", "core.askPass=", "-c", "http.followRedirects=false", "-c", "http.sslVerify=true", "-c", "fetch.fsckObjects=true" })
            info.ArgumentList.Add(arg);
        if (provider!=null) await provider.ConfigureReviewFetch(info,url!,token);
        foreach (string arg in args) info.ArgumentList.Add(arg);
        using var process = Process.Start(info)!;
        info.Environment.Remove("CODEATLAS_REVIEW_AUTH");
        process.StandardInput.Close();
        var stderr = ReadOutput(process.StandardError, token,truncate:true);
        var stdout = ReadOutput(process.StandardOutput, token);
        try
        {
            await Task.WhenAll(process.WaitForExitAsync(token), stdout, stderr).WaitAsync(token);
            if (process.ExitCode != 0)
                throw Failure(stderr.Result,process.ExitCode);
            return stdout.Result;
        }
        finally
        {
            try { if (!process.HasExited) process.Kill(entireProcessTree: true); }
            catch (InvalidOperationException) when (process.HasExited) { }
        }
    }

    private ReviewException Failure(string error,int exit)
    {
        bool Has(string fragment)=>error.Contains(fragment,StringComparison.OrdinalIgnoreCase);
        ReviewException Problem(string reason,string message,int code=502)
        {
            Fail(reason,exit);
            return new ReviewException(code,message);
        }
        if (Has("couldn't find remote ref")) return Problem("missingRef","PR head is no longer available. Refresh the review.",404);
        if (Has("repository not found") || Has("error: 404"))
            return Problem("notFound","GitHub could not find the repository or denied access to its contents. Check the account in Project settings → Git & GitHub.",404);
        if (Has("SAML") || Has("single sign-on")) return Problem("sso","GitHub requires organization SSO for this account.",403);
        if (Has("error: 403") || Has("access denied")) return Problem("denied","GitHub denied Git read access. Check repository permissions and organization SSO.",403);
        if (Has("authentication failed") || Has("could not read username") || Has("could not read password") ||
            Has("terminal prompts disabled") || Has("error: 401") || Has("permission denied (publickey"))
            return Problem("authentication","Git authentication failed. Choose an account with read access in Project settings → Git & GitHub.",401);
        if (Has("host key verification failed")) return Problem("hostKey","Git could not verify the SSH host key. Check your GitHub SSH configuration.");
        if (Has("could not resolve") || Has("failed to connect") || Has("connection timed out"))
            return Problem("network","Git could not connect to GitHub. Check your network or VPN.");
        if (Has("certificate") || Has("SSL connect")) return Problem("tls","Git could not verify the HTTPS connection to GitHub.");
        if (Has("no space left")) return Problem("diskFull","The review object cache has run out of disk space.");
        if (Has("unknown option") || Has("unknown switch")) return Problem("unsupportedGit","Git rejected a required option. Check the installed Git version.");
        if (Has("bad object") || Has("invalid object") || Has("missing blob") || Has("index-pack failed"))
            return Problem("objects","Git could not verify the downloaded objects. Check the local clone and available disk space.");
        return Problem("git",$"Git failed at {Status!.Stage} while loading PR objects (exit {exit}). Save diagnostics ZIP for details.");
    }

    private static async Task<string> ReadOutput(StreamReader reader, CancellationToken token,bool truncate=false)
    {
        const int limit = 16384;
        var output = new StringBuilder();
        var buffer = new char[4096];
        int read;
        while ((read = await reader.ReadAsync(buffer.AsMemory(), token)) > 0)
            output.Append(buffer, 0, Math.Min(read, limit - output.Length));
        if (!truncate && output.Length == limit) throw new ReviewException(502, "Git returned unexpected pull request metadata.");
        return output.ToString();
    }
}
