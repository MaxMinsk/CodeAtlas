using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

internal sealed partial class GithubReviews
{
    private const string ApiRoot = "https://api.github.com/";
    private const string ApiVersion = "2022-11-28";
    private const string Accept = "application/vnd.github+json";
    private const int PullPageSize = 30;
    private const int DetailPageSize = 100;
    private const int FilePageLimit = 30;
    private const int CommentPageLimit = 20;
    private static readonly HttpClient Http = new(new HttpClientHandler { AllowAutoRedirect = false })
    {
        Timeout = TimeSpan.FromSeconds(30)
    };

    private readonly string repository;
    private readonly string repositoryPath;
    private readonly string? accessToken;
    private readonly Lazy<Task<string?>> cli;
    private readonly GithubAvatars? avatars;

    public GithubReviews(string repository,GithubAccount? selected=null,GithubAvatars? avatars=null)
    {
        if (!ReviewHub.ValidRepository(repository))
            throw new ArgumentException("Select a GitHub repository in owner/name format.", nameof(repository));

        this.repository = repository;
        this.avatars = avatars;
        repositoryPath = $"repos/{repository}";
        this.selected=selected;
        accessToken = selected!=null ? null : new[] { "GH_TOKEN", "GITHUB_TOKEN" }
            .Select(Environment.GetEnvironmentVariable)
            .FirstOrDefault(value => !string.IsNullOrWhiteSpace(value))?.Trim();
        cli = new(() => selected==null && accessToken is null ? FindAuthenticatedCli() : Task.FromResult<string?>(null));
    }

    // Concurrent requests share one time-limited probe. Cancelling a request
    // only cancels its wait, not discovery for every other reviewer request.
    private Task<string?> Cli(CancellationToken token) => cli.Value.WaitAsync(token);
    public async Task<string> AuthMode(CancellationToken token) =>
        selected?.Mode ?? (accessToken is not null ? "token" : await Cli(token) is not null ? "gh" : "anonymous");
    public string AccountId { get; }=Guid.NewGuid().ToString("N");

    private static bool IsRequestedReviewer(JsonElement pull,string login)
    {
        var reviewers=Child(pull,"requested_reviewers");
        return reviewers.ValueKind==JsonValueKind.Array && reviewers.EnumerateArray().Any(user=>
            Text(user,"login").Equals(login,StringComparison.OrdinalIgnoreCase));
    }

    public async Task<PullPage> List(string state, string? author, string? query, int page, bool requested, CancellationToken token)
    {
        if (page < 1) throw new ReviewException(400, "Choose a positive page number.");
        string stateFilter = state switch
        {
            "all" => "",
            "open" => " is:open",
            "merged" => " is:merged",
            "closed" => " is:closed is:unmerged",
            _ => throw new ReviewException(400, "Choose Open, Merged, Closed, or All.")
        };

        var search = new StringBuilder($"repo:{repository} is:pr{stateFilter}");
        if (requested)
        {
            if (await AuthMode(token)=="anonymous")
                throw new ReviewException(401,"Sign in to GitHub to see your review requests. Choose an account in Project settings → Git & GitHub.");
            search.Append(" review-requested:@me");
        }
        author = author?.Trim();
        if (!string.IsNullOrEmpty(author))
        {
            if (!Regex.IsMatch(author, @"\A(?:app/)?[A-Za-z0-9](?:[A-Za-z0-9_-]{0,99})(?:\[bot\])?\z"))
                throw new ReviewException(400, "Enter a valid GitHub username.");
            if (author.EndsWith("[bot]", StringComparison.Ordinal))
                author = "app/" + author[..^5].Replace("app/", "", StringComparison.Ordinal);
            search.Append(" author:").Append(author);
        }
        // Pin the reviewer even when the CLI default changes externally.
        string? login=requested ? await Identity(token) : null;
        if (query?.StartsWith('#')==true && int.TryParse(query.AsSpan(1),NumberStyles.None,CultureInfo.InvariantCulture,out int number) && number>0)
        {
            var pull=(await Request(PullPath(number),token)).Body;
            if (login!=null && !IsRequestedReviewer(pull,login)) return new PullPage([],0,false,[]);
            var row=ParsePull(pull);
            bool include=page==1 && (state=="all" || state==row.State) &&
                (string.IsNullOrEmpty(author) || row.Author.Equals(author,StringComparison.OrdinalIgnoreCase));
            return new PullPage(include?[row]:[],include?1:0,false,[row.Author]);
        }
        if (!string.IsNullOrWhiteSpace(query))
        {
            if (query.Length > 200)
                throw new ReviewException(400, "Keep the search text to 200 characters or fewer.");
            // Quotes make the search text literal and keep GitHub qualifiers under our control.
            string phrase = query.Replace('"', ' ').Replace('\\', ' ');
            phrase = string.Join(' ', phrase.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries));
            if (phrase.Length > 0)
                search.Append(" in:title,body \"").Append(phrase).Append('"');
        }

        if ((long)(page - 1) * PullPageSize >= 1000)
            throw new ReviewException(400, "GitHub limits search to the first 1,000 results. Narrow your search.");
        string endpoint = FormattableString.Invariant(
            $"search/issues?q={Uri.EscapeDataString(search.ToString())}&sort=updated&order=desc&per_page={PullPageSize}&page={page}");
        var result = await Request(endpoint, token);
        PullItem[] items = Child(result.Body, "items").EnumerateArray()
            .Where(item => string.Equals(Text(item, "repository_url"), ApiRoot + repositoryPath, StringComparison.OrdinalIgnoreCase))
            .Where(item => Child(item, "pull_request").ValueKind == JsonValueKind.Object)
            .Select(ParsePull).ToArray();
        int total = Number(result.Body, "total_count");
        return new PullPage(items, total, page * PullPageSize < Math.Min(1000, total),
            items.Select(item => item.Author).Where(name => name != "ghost")
                .Distinct(StringComparer.OrdinalIgnoreCase).Order(StringComparer.OrdinalIgnoreCase).ToArray());
    }

    public async Task<string> Revision(int number,CancellationToken token)
    {
        var sha=Text(Child((await Request(PullPath(number),token)).Body,"head"),"sha");
        if (!IsSha(sha)) throw new ReviewException(502,"GitHub returned no valid PR head.");
        return sha;
    }

    public async Task<ReviewHead[]> OpenHeads(CancellationToken token)
    {
        var result=await Request(repositoryPath+"/pulls?state=open&sort=updated&direction=desc&per_page=100",token);
        string? login=selected?.Login;
        if(string.IsNullOrEmpty(login) && await AuthMode(token)!="anonymous" && result.Body.GetArrayLength()>2)
        {
            try { login=await Identity(token); }
            catch(ReviewException){ /* Leave the provider's recency order intact. */ }
        }
        int Priority(JsonElement pull)
        {
            if(string.IsNullOrEmpty(login))return 0;
            if(IsRequestedReviewer(pull,login))return 2;
            return Author(pull).Equals(login,StringComparison.OrdinalIgnoreCase)?1:0;
        }
        return result.Body.EnumerateArray().Select(p=>new ReviewHead(Number(p,"number"),Text(Child(p,"head"),"sha"),this,Priority(p)))
            .Where(h=>h.Number>0 && IsSha(h.Sha)).ToArray();
    }

    public async Task<PullDetails> Details(int number, CancellationToken token,string? knownDiff=null,
        PullReadProgress? progress=null)
    {
        string endpoint = PullPath(number);
        var pull = (await Request(endpoint, token)).Body;
        // Only the patch pages are immutable for a verified pair of commits.
        // The account, comments and permission to publish must always be refreshed.
        string head = Text(Child(pull, "head"), "sha");
        string basis = Text(Child(pull, "base"), "sha");
        string? key=IsSha(head)&&IsSha(basis)?$"{AccountId}.{number}.{basis}.{head}":null;
        bool reuse=key!=null && key==knownDiff;
        if (progress!=null)
        {
            progress.TotalFiles=Number(pull,"changed_files");
            progress.TotalComments=Number(pull,"review_comments");
            progress.Stage="pages";
        }
        var filesTask = reuse ? Task.FromResult((Items:Array.Empty<ReviewFile>(),Truncated:false))
            : ReadPages(endpoint + "/files", FilePageLimit, ParseFile, token,
                progress==null?null:n=>progress.Files=n);
        var commentsTask = ReadPages(endpoint + "/comments", CommentPageLimit, ParseComment, token,
            progress==null?null:n=>progress.Comments=n);
        await Task.WhenAll(filesTask, commentsTask);
        if (progress!=null) progress.Stage="verify";
        var files = await filesTask;
        var comments = await commentsTask;
        var latest=(await Request(endpoint,token)).Body;
        if (!IsSha(head) || Text(Child(latest,"head"),"sha")!=head || Text(Child(latest,"base"),"sha")!=basis)
            throw new ReviewException(409,"The PR changed while its files were loading. Reload the review.");
        pull=latest;
        var item = ParsePull(pull);
        string? author=null,readOnlyReason=null;
        if(Flag(pull,"locked")) readOnlyReason="This pull request is locked on GitHub.";
        else if(await AuthMode(token)=="anonymous") readOnlyReason="No GitHub account is signed in for this review.";
        else
        {
            try { author=await Identity(token); }
            catch(ReviewException e) when(e.Status is 401 or 403 or 404 or 409)
            {
                readOnlyReason="GitHub could not verify the review account.";
            }
        }
        bool incomplete=files.Truncated || (!reuse && Number(pull,"changed_files")>files.Items.Length)
            || files.Items.Any(file=>file.Truncated);
        var details = new PullDetails(item, Text(pull, "body"), Text(Child(pull, "base"), "ref"),
            Text(Child(pull, "head"), "ref"), head, files.Items, comments.Items,
            incomplete || comments.Truncated, author!=null,AccountId,author,author==null?null:reviewer?.AvatarId,
            readOnlyReason,incomplete?null:key,reuse,basis);
        if (!reuse) RememberSourceFiles(number,head,null,null,files.Items,details);
        else if (details.DiffKey is { } diff && ReviewPreview(number,diff) is { } previous)
        {
            // Refresh the discussion too, keeping the same verified file array.
            var refreshed=details with { Files=previous.Files, FilesReused=false };
            RememberSourceFiles(number,head,null,null,previous.Files,refreshed);
        }
        return details;
    }

    public async Task<ReviewComment> Comment(int number, string head, string path, int line, string side, string body,
        CancellationToken token)
    {
        string endpoint = PullPath(number);
        if (await AuthMode(token) == "anonymous")
            throw new ReviewException(401, "Sign in with GitHub CLI or set GH_TOKEN with pull request write access.");
        if (!IsSha(head) || string.IsNullOrEmpty(path) || path.Length > 4096
            || line < 1 || side is not ("LEFT" or "RIGHT") || string.IsNullOrWhiteSpace(body) || body.Length > 65536)
            throw new ReviewException(400, "Choose a valid diff line and enter a comment of 65,536 characters or fewer.");

        CheckReviewHead((await Request(endpoint, token)).Body, head);
        ReviewFile? target = null;
        for (int page = 1; page <= FilePageLimit; page++)
        {
            var result = await Request(PagePath(endpoint + "/files", page), token);
            target = result.Body.EnumerateArray().Select(ParseFile)
                .FirstOrDefault(file => string.Equals(file.Path, path, StringComparison.Ordinal));
            if (target is not null || !result.More) break;
        }
        if (target is null || target.Truncated || target.Binary || !ReviewDiff.Valid(target.Patch, line, side))
            throw new ReviewException(422, "This line is no longer available for an inline comment. Reload the pull request.");

        var payload = JsonSerializer.Serialize(new { body, commit_id = head, path, line, side });
        await Identity(token);
        CheckReviewHead((await Request(endpoint, token)).Body, head);
        return ParseComment((await Request(endpoint + "/comments", token, payload)).Body);
    }

    public async Task<ReviewComment> Reply(int number,ReplyRequest input,CancellationToken token)
    {
        string endpoint=PullPath(number);
        if(await AuthMode(token)=="anonymous")throw new ReviewException(401,"Sign in to GitHub before replying.");
        if(!IsSha(input.Head)||input.CommentId<=0||string.IsNullOrWhiteSpace(input.Body)||input.Body.Length>65536)
            throw new ReviewException(400,"Select a review thread and enter a reply of up to 65,536 characters.");
        var id=input.CommentId.ToString(CultureInfo.InvariantCulture);
        var parent=(await Request(repositoryPath+"/pulls/comments/"+id,token)).Body;
        if(!Text(parent,"pull_request_url").Equals(ApiRoot+endpoint,StringComparison.OrdinalIgnoreCase)||
            Child(parent,"in_reply_to_id").ValueKind==JsonValueKind.Number||
            Child(parent,"id") is not {ValueKind:JsonValueKind.Number} parentId || parentId.GetInt64()!=input.CommentId)
            throw new ReviewException(409,"Choose the root comment of a thread on this pull request.");
        await Identity(token);
        CheckReviewHead((await Request(endpoint,token)).Body,input.Head);
        var payload=JsonSerializer.Serialize(new {body=input.Body.Trim()});
        return ParseComment((await Request(endpoint+"/comments/"+id+"/replies",token,payload)).Body);
    }

    public async Task<object> Decide(int number,DecisionRequest input,CancellationToken token)
    {
        string endpoint=PullPath(number);
        string body=input.Body?.Trim()??"";
        if(!IsSha(input.Head)||input.Event is not ("APPROVE" or "REQUEST_CHANGES")||
            body.Length>65536||input.Event=="REQUEST_CHANGES"&&body.Length==0)
            throw new ReviewException(400,"Choose a review and describe any requested changes (up to 65,536 characters).");
        if(await AuthMode(token)=="anonymous")throw new ReviewException(401,"Sign in before reviewing.");
        var reviewer=await Identity(token);
        if(!reviewer.Equals(input.Reviewer,StringComparison.OrdinalIgnoreCase))
            throw new ReviewException(409,"The reviewer changed. Refresh this pull request.");
        var pull=(await Request(endpoint,token)).Body;
        CheckReviewHead(pull,input.Head);
        if(Text(pull,"state")!="open")throw new ReviewException(409,"This pull request is no longer open.");
        if(reviewer.Equals(Author(pull),StringComparison.OrdinalIgnoreCase))
            throw new ReviewException(403,"You cannot approve or request changes on your own pull request.");
        var payload=new Dictionary<string,string>{{"commit_id",input.Head},{"event",input.Event}};
        if(body.Length>0)payload["body"]=body;
        try
        {
            var result=(await Request(endpoint+"/reviews",token,JsonSerializer.Serialize(payload))).Body;
            var state=Text(result,"state");
            if(state!=(input.Event=="APPROVE"?"APPROVED":"CHANGES_REQUESTED")||
                !input.Head.Equals(Text(result,"commit_id"),StringComparison.OrdinalIgnoreCase))
                throw new ReviewException(502,"Unexpected review response. Check GitHub before retrying.");
            return new {state};
        }
        catch(ReviewException e) when(e.Status==422)
        {
            throw new ReviewException(422,"GitHub rejected the review. Check your permissions and pending reviews on GitHub.");
        }
    }

    private static void CheckReviewHead(JsonElement pull, string head)
    {
        if (Flag(pull, "locked")) throw new ReviewException(403, "This pull request is locked.");
        if (!string.Equals(Text(Child(pull, "head"), "sha"), head, StringComparison.OrdinalIgnoreCase))
            throw new ReviewException(409, "The pull request head changed. Reload the diff before submitting.");
    }

    private static bool IsSha(string? value) =>
        value is not null && value.Length is 40 or 64 && value.All(Uri.IsHexDigit);

    private string PullPath(int number)
    {
        if (number < 1) throw new ReviewException(400, "Choose a valid pull request number.");
        return FormattableString.Invariant($"{repositoryPath}/pulls/{number}");
    }

    private static string PagePath(string endpoint, int page) =>
        FormattableString.Invariant($"{endpoint}?per_page={DetailPageSize}&page={page}");

    private async Task<(T[] Items, bool Truncated)> ReadPages<T>(string endpoint, int limit,
        Func<JsonElement, T> parse, CancellationToken token,Action<int>? report=null)
    {
        var items = new List<T>();
        for (int page = 1; page <= limit; page++)
        {
            var result = await Request(PagePath(endpoint, page), token);
            items.AddRange(result.Body.EnumerateArray().Select(parse));
            report?.Invoke(items.Count);
            if (!result.More) return (items.ToArray(), false);
        }
        return (items.ToArray(), true);
    }

    private PullItem ParsePull(JsonElement value)
    {
        bool merged = Flag(value, "merged") || OptionalText(Child(value, "pull_request"), "merged_at") is not null;
        return new PullItem(Number(value, "number"), Text(value, "title"), Author(value),
            merged ? "merged" : Text(value, "state"), Flag(value, "draft"),
            Text(value, "updated_at"), Text(value, "html_url"),avatars?.Observe(Child(value,"user")));
    }

    private static ReviewFile ParseFile(JsonElement value)
    {
        string? patch = OptionalText(value, "patch");
        int additions = Number(value, "additions");
        int deletions = Number(value, "deletions");
        bool binary = Flag(value, "binary") || patch?.StartsWith("Binary files ", StringComparison.Ordinal) == true
            || patch?.StartsWith("GIT binary patch", StringComparison.Ordinal) == true;
        bool truncated = !binary && !PatchComplete(patch, additions, deletions);
        string? blob=OptionalText(value,"sha");
        return new ReviewFile(Text(value, "filename"), OptionalText(value, "previous_filename"),
            Text(value, "status"), additions, deletions, patch, truncated, binary, IsSha(blob)?blob:null);
    }

    private static bool PatchComplete(string? patch, int additions, int deletions)
    {
        if (patch is null) return additions == 0 && deletions == 0;
        foreach (Range range in patch.AsSpan().Split('\n'))
        {
            ReadOnlySpan<char> line = patch.AsSpan(range);
            if (line.StartsWith("+", StringComparison.Ordinal)) additions--;
            if (line.StartsWith("-", StringComparison.Ordinal)) deletions--;
        }
        return additions == 0 && deletions == 0;
    }

    private ReviewComment ParseComment(JsonElement value)
    {
        var id = Child(value, "id");
        var line = Child(value, "line");
        var parent = Child(value,"in_reply_to_id");
        var original = Child(value,"original_line");
        bool fileLevel=Text(value,"subject_type")=="file";
        return new ReviewComment(id.ValueKind == JsonValueKind.Number ? id.GetInt64() : 0,
            Author(value), Text(value, "body"), Text(value, "path"),
            line.ValueKind == JsonValueKind.Number ? line.GetInt32() : null,
            Text(value, "side"), Text(value, "created_at"), Text(value, "html_url"),
            parent.ValueKind==JsonValueKind.Number ? parent.GetInt64() : null,
            original.ValueKind==JsonValueKind.Number ? original.GetInt32() : null,
            !fileLevel && line.ValueKind==JsonValueKind.Null && original.ValueKind==JsonValueKind.Number,fileLevel,
            avatars?.Observe(Child(value,"user")));
    }

    private static JsonElement Child(JsonElement value, string name) =>
        value.ValueKind == JsonValueKind.Object && value.TryGetProperty(name, out var child) ? child : default;
    private static string? OptionalText(JsonElement value, string name) =>
        Child(value, name) is { ValueKind: JsonValueKind.String } child ? child.GetString() : null;
    private static string Text(JsonElement value, string name) => OptionalText(value, name) ?? "";
    private static int Number(JsonElement value, string name) =>
        Child(value, name) is { ValueKind: JsonValueKind.Number } child ? child.GetInt32() : 0;
    private static bool Flag(JsonElement value, string name) => Child(value, name).ValueKind == JsonValueKind.True;
    private static string Author(JsonElement value) => OptionalText(Child(value, "user"), "login") ?? "ghost";

    internal async Task AuthorizeRequest(HttpRequestMessage request, CancellationToken token)
    {
        if (selected!=null)
            request.Headers.Authorization=await AccountAuthorization(token);
        else if (accessToken is not null)
        {
            if (!Regex.IsMatch(accessToken, @"\A[A-Za-z0-9_.~+/-]+=*\z"))
                throw new ReviewException(401, "The GitHub token has an invalid format. Check GH_TOKEN or GITHUB_TOKEN.");
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", accessToken);
        }
    }

    private async Task<ApiResult> Request(string endpoint, CancellationToken token, string? payload = null)
    {
        try
        {
            if (await Cli(token) is string gh) return await RequestWithCli(gh, endpoint, payload, token);

            using var request = new HttpRequestMessage(payload is null ? HttpMethod.Get : HttpMethod.Post, ApiRoot + endpoint);
            request.Headers.UserAgent.ParseAdd("CodeAtlas/1.0");
            request.Headers.Accept.ParseAdd(Accept);
            request.Headers.Add("X-GitHub-Api-Version", ApiVersion);
            await AuthorizeRequest(request,token);
            if (payload is not null)
                request.Content = new StringContent(payload, Encoding.UTF8, "application/json");
            else
                request.Headers.CacheControl = new CacheControlHeaderValue { NoCache = true };
            using var response = await Http.SendAsync(request, token);
            if (!response.IsSuccessStatusCode)
                throw ApiError((int)response.StatusCode, response.Headers.RetryAfter is not null
                    || response.Headers.TryGetValues("X-RateLimit-Remaining", out var limits) && limits.Contains("0"),
                    payload is not null);
            using var document = await JsonDocument.ParseAsync(await response.Content.ReadAsStreamAsync(token), cancellationToken: token);
            bool more = response.Headers.TryGetValues("Link", out var links) && links.Any(HasNext);
            return new ApiResult(document.RootElement.Clone(), more);
        }
        catch (OperationCanceledException) when (!token.IsCancellationRequested)
        {
            throw Unavailable(payload is not null, true);
        }
        catch (Exception ex) when (ex is HttpRequestException or IOException or JsonException or Win32Exception)
        {
            throw Unavailable(payload is not null, false);
        }
    }

    private static async Task<ApiResult> RequestWithCli(string executable, string endpoint, string? payload, CancellationToken token)
    {
        string[] arguments = ["api", endpoint, "--hostname", "github.com", "--include", "--method",
            payload is null ? "GET" : "POST", "-H", $"Accept: {Accept}", "-H", $"X-GitHub-Api-Version: {ApiVersion}"];
        if (payload is not null)
            arguments = [.. arguments, "-H", "Content-Type: application/json", "--input", "-"];
        else
            arguments = [.. arguments, "-H", "Cache-Control: no-cache"];
        var result = await RunCli(executable, arguments, payload, TimeSpan.FromSeconds(30), token);
        var headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        using var lines = new StringReader(result.Output);
        string[] statusParts = (lines.ReadLine() ?? "").Split(' ', StringSplitOptions.RemoveEmptyEntries);
        if (statusParts.Length < 2 || !statusParts[0].StartsWith("HTTP/", StringComparison.Ordinal)
            || !int.TryParse(statusParts[1], NumberStyles.None, CultureInfo.InvariantCulture, out int status))
            throw Unavailable(payload is not null, false);

        while (lines.ReadLine() is { Length: > 0 } line)
        {
            int split = line.IndexOf(':');
            if (split > 0) headers[line[..split]] = line[(split + 1)..].Trim();
        }
        if (status is < 200 or >= 300)
            throw ApiError(status, headers.ContainsKey("Retry-After")
                || headers.GetValueOrDefault("X-RateLimit-Remaining") == "0", payload is not null);
        if (result.ExitCode != 0) throw Unavailable(payload is not null, false);
        using var document = JsonDocument.Parse(lines.ReadToEnd());
        return new ApiResult(document.RootElement.Clone(), HasNext(headers.GetValueOrDefault("Link", "")));
    }

    private static bool HasNext(string value) => value.Contains("rel=\"next\"", StringComparison.OrdinalIgnoreCase);

    private static ReviewException ApiError(int status, bool rateLimited, bool write) => status switch
    {
        429 => new ReviewException(429, "GitHub rate limited the request. Wait and try again."),
        403 when rateLimited => new ReviewException(429, "GitHub rate limited the request. Wait and try again."),
        401 => new ReviewException(401, "GitHub could not authenticate. Sign in again or update GH_TOKEN."),
        403 => new ReviewException(403, write
            ? "GitHub denied the submission. Check pull request write access for this repository."
            : "GitHub denied access. Check repository permissions and organization SSO."),
        404 => new ReviewException(404, "GitHub could not find the repository or pull request. Check the name and access."),
        409 when write => new ReviewException(409, "GitHub reported a conflict. Reload the pull request before retrying."),
        422 => new ReviewException(422, write
            ? "GitHub rejected the comment. Reload the diff and check the selected line."
            : "GitHub rejected the search or request. Check the selected repository and filters."),
        _ => Unavailable(write, false)
    };

    private static ReviewException Unavailable(bool write, bool timedOut) => new(timedOut ? 504 : 502,
        write
            ? "GitHub did not confirm the submission. Check GitHub before trying again."
            : timedOut ? "GitHub took too long to respond. Try again." : "GitHub could not complete the request. Try again.");

    private static async Task<string?> FindAuthenticatedCli()
    {
        string executable = OperatingSystem.IsWindows() ? "gh.exe" : "gh";
        foreach (string entry in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator))
        {
            string folder = entry.Trim().Trim('"');
            if (!Path.IsPathFullyQualified(folder)) continue;
            string path = Path.GetFullPath(Path.Combine(folder, executable));
            string fromRepository = Path.GetRelativePath(Environment.CurrentDirectory, path);
            if (!Path.IsPathRooted(fromRepository) && !fromRepository.StartsWith(".." + Path.DirectorySeparatorChar, StringComparison.Ordinal))
                continue;
            if (!File.Exists(path)) continue;
            try
            {
                // A stale inactive profile must not disable the active sign-in.
                var status = await RunCli(path, ["auth", "status", "--hostname", "github.com", "--active"], null,
                    TimeSpan.FromSeconds(5), CancellationToken.None);
                if (status.ExitCode!=0)
                    status=await RunCli(path, ["auth","status","--hostname","github.com"], null,
                        TimeSpan.FromSeconds(5), CancellationToken.None);
                return status.ExitCode == 0 ? path : null;
            }
            catch (Exception ex) when (ex is OperationCanceledException or Win32Exception or IOException)
            {
                return null;
            }
        }
        return null;
    }

    private static async Task<(int ExitCode, string Output)> RunCli(string executable, string[] arguments,
        string? input, TimeSpan timeout, CancellationToken token,bool savedGh=false)
    {
        using var cancel = CancellationTokenSource.CreateLinkedTokenSource(token);
        cancel.CancelAfter(timeout);
        var info = new ProcessStartInfo(executable)
        {
            WorkingDirectory = OperatingSystem.IsWindows() ? Path.GetPathRoot(Environment.SystemDirectory)! : "/",
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            RedirectStandardInput = true,
            StandardInputEncoding = new UTF8Encoding(false),
            StandardOutputEncoding = Encoding.UTF8
        };
        foreach (string argument in arguments) info.ArgumentList.Add(argument);
        info.Environment["GH_PROMPT_DISABLED"] = "1";
        info.Environment["GIT_TERMINAL_PROMPT"] = "0";
        info.Environment["GCM_INTERACTIVE"] = "never";
        info.Environment["GH_NO_UPDATE_NOTIFIER"] = "1";
        info.Environment["GH_NO_EXTENSION_UPDATE_NOTIFIER"] = "1";
        info.Environment["NO_COLOR"] = "1";
        // The default provider still honors environment overrides. Explicit account
        // discovery/selection must query saved CLI profiles in the child process.
        if(savedGh)
        {
            info.Environment.Remove("GH_TOKEN");
            info.Environment.Remove("GITHUB_TOKEN");
        }
        foreach (string variable in new[] { "GH_DEBUG", "GH_FORCE_TTY", "GH_REPO", "GIT_DIR", "GIT_WORK_TREE" })
            info.Environment.Remove(variable);

        using var process = Process.Start(info)!;
        try
        {
            var stdout = process.StandardOutput.ReadToEndAsync(cancel.Token);
            var drainErrors = process.StandardError.BaseStream.CopyToAsync(Stream.Null, cancel.Token);
            if (input is not null)
                await process.StandardInput.WriteAsync(input.AsMemory(), cancel.Token);
            process.StandardInput.Close();
            await Task.WhenAll(stdout, drainErrors, process.WaitForExitAsync(cancel.Token));
            return (process.ExitCode, await stdout);
        }
        finally
        {
            try
            {
                if (!process.HasExited) process.Kill(entireProcessTree: true);
            }
            catch (Exception ex) when (ex is InvalidOperationException or Win32Exception) { }
        }
    }

    private sealed record ApiResult(JsonElement Body, bool More);
}
