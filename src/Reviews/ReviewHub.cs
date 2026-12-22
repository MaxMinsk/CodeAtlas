using System.Text.RegularExpressions;

sealed class ReviewHub
{
    private readonly LocalReviewAccounts accounts;
    private readonly string? origin;
    private readonly GitPulls? refs;
    private readonly bool demo;
    private readonly bool offline;
    private readonly Options options;
    internal HistoryMetrics History { get; }=new();
    private long gitUntil;
    private const string DemoRepo="Demo/Starfall";
    private enum Work { LocalGit, GitHub }
    private static Work ProviderWork(string? source) => source=="github" ? Work.GitHub : Work.LocalGit;

    public static bool ValidRepository(string name) =>
        Regex.IsMatch(name,@"\A[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9_.-]{1,100}\z")
            && name.Split('/')[1] is not ("." or "..");

    internal static string? Detect(GitSource git,out string login)
    {
        login="";
        string url;
        try { url=git.Run("remote","get-url","origin").Trim(); }
        catch (InvalidOperationException) { return null; }
        var m=Regex.Match(url,@"\A(?:https://(?:[^/@\s]+@)?github\.com/|git@github\.com:|ssh://git@github\.com/)([^?#\s]+?)(?:\.git)?/?\z",
            RegexOptions.IgnoreCase|RegexOptions.CultureInvariant);
        if(!m.Success||!ValidRepository(m.Groups[1].Value))return null;
        var user=Regex.Match(url,@"\Ahttps://([A-Za-z0-9][A-Za-z0-9_-]{0,38})@github\.com/",RegexOptions.IgnoreCase);
        if(user.Success)login=user.Groups[1].Value;
        return m.Groups[1].Value;
    }

    public ReviewHub(GitSource git,Options options)
    {
        this.options=options;
        demo=options.Demo;
        offline=options.Offline;
        string login="";
        origin=demo ? DemoRepo : Detect(git,out login);
        if (origin!=null && (!offline || demo))
            refs=new GitPulls(git,origin,demo);
        accounts=new LocalReviewAccounts(origin,login,options);
    }

    public string? Origin => origin;
    public AccountCheck AccountHealth => accounts.Health;
    public async Task<(ReviewHead[] Items,string Source)> OpenHeads(string sha,CancellationToken token)
    {
        if (origin==null || refs==null) throw new ReviewException(400,"No GitHub origin.");
        if (Environment.TickCount64<Interlocked.Read(ref gitUntil))
            return (await refs.OpenHeads(sha,token),"git");
        try { return (await accounts.Github(origin).OpenHeads(token),"github"); }
        catch (ReviewException e) when (e.Status is 401 or 403 or 404 or 422 or 429 or >=500)
        {
            Interlocked.Exchange(ref gitUntil,Environment.TickCount64+300000);
            return (await refs.OpenHeads(sha,token),"git");
        }
    }

    private bool Local(string name) => string.Equals(name,origin,StringComparison.OrdinalIgnoreCase);
    private GitPulls LocalProvider(string name) => Local(name) && refs!=null ? refs :
        throw new ReviewException(404,"This repository is not available through local Git.");

    private object Configuration() => new {
        offline, origin, demo, smartDiff=true, repositories=(demo ? new[]{DemoRepo} : []).Concat(accounts.Repositories).ToArray()
    };

    private async Task<object> List(string sha,string repository,string state,string? author,string? q,
        int page,bool refresh,bool requested,CancellationToken token)
    {
        if (state is not ("open" or "merged" or "closed" or "all") || page is <1 or >34 ||
            author?.Length>100 || q?.Length>200) throw new ReviewException(400,"Invalid pull request filters.");
        // Git refs do not carry review requests. A fallback would silently
        // replace the signed-in reviewer's queue with all pull requests.
        if (requested && (offline || demo && Local(repository)))
            throw new ReviewException(400,"Review requests require a connected GitHub repository and account.");
        if (!(demo && Local(repository)))
        {
            var github=accounts.Github(repository);
            if (requested || refresh || !Local(repository) || Environment.TickCount64>=Interlocked.Read(ref gitUntil))
            {
                try
                {
                    var list=await github.List(state,author,q,page,requested,token);
                    if (requested && github!=accounts.Github(repository))
                        throw new ReviewException(409,"The review account changed. Refresh your review requests.");
                    if (Local(repository)) Interlocked.Exchange(ref gitUntil,0);
                    return new { repository, source="github",auth=await github.AuthMode(token),github.AccountId, list };
                }
                catch (ReviewException ex) when (!requested && Local(repository) && ex.Status is 401 or 403 or 404 or 422 or 429 or >=500)
                {
                    Interlocked.Exchange(ref gitUntil,Environment.TickCount64+300000);
                }
            }
        }
        var local=await LocalProvider(repository).List(sha,state,author,q,page,refresh,token);
        return new { repository, source=demo?"demo":"git",auth="read-only",list=local,limited=refs?.Limited==true };
    }

    public void Map(WebApplication app,GitSource git,Func<string,bool> available,string serverId,ReviewIndex revisions,
        Func<string,UnityGraph?> graph,Action<DiagnosticReport.EventKind,Exception?> report)
    {
        Branches.Map(app,git,available);
        string Snapshot(string sha)
        {
            if (!available(sha)) throw new ReviewException(409,"Snapshot changed. Reload the page.");
            return sha;
        }
        // Keep the local history and diff budget available during slow API
        // requests. Mixed operations take only one slot, never both.
        var localSlots=new SemaphoreSlim(4,4);
        var githubSlots=new SemaphoreSlim(4,4);
        void LogFailure(Work work,Exception error)
        {
            app.Logger.LogWarning("Review request failed with 502 ({Category}, {ExceptionType})",work,error.GetType().Name);
            // Desktop retains structured diagnostic events, not console output.
            report(work==Work.GitHub ? DiagnosticReport.EventKind.GitHubReviewFailed
                : DiagnosticReport.EventKind.GitReviewFailed,error);
        }
        async Task<IResult> Execute(Work work,Func<Task<object>> load,CancellationToken token)
        {
            var slots=work==Work.GitHub ? githubSlots : localSlots;
            await slots.WaitAsync(token);
            try { return Results.Ok(await load()); }
            catch (ReviewException e)
            {
                if (e.Status==502) LogFailure(work,e);
                return Results.Json(new {error=e.Message,retryable=e.Retryable},statusCode:e.Status);
            }
            catch (ArgumentException) { return Results.BadRequest(new {error="Invalid revision, file or filter."}); }
            catch (KeyNotFoundException) { return Results.NotFound(new {error="The selected revision or file was not found."}); }
            catch (OperationCanceledException) { return Results.Json(new {error="Request timed out."},statusCode:504); }
            catch (Exception e) when (e is InvalidOperationException or IOException or InvalidDataException or HttpRequestException)
            {
                LogFailure(work,e);
                return Results.Json(new {error="Could not read the review. Check Git objects and repository access."},statusCode:502);
            }
            finally { slots.Release(); }
        }
        Task<IResult> Read(Func<object> fn,CancellationToken token) => Execute(Work.LocalGit,()=>Task.Run(fn,token),token);
        app.MapGet("/api/history",(string sha,int? offset,string? path,string? author,string? q,CancellationToken token)=>
            Read(()=>CommitReview.History(git,Snapshot(sha),offset??0,path,author,q),token));
        app.MapGet("/api/commit",(string sha,string id,CancellationToken token)=>
            Read(()=>CommitReview.Details(git,Snapshot(sha),id),token));
        app.MapGet("/api/commit/pull",(string sha,string id,CancellationToken token)=>
            Execute(!offline && !demo && origin!=null ? Work.GitHub : Work.LocalGit,async ()=>{
                var hash=CommitReview.Resolve(git,Snapshot(sha),id);
                if (origin==null || refs==null) return new {number=(int?)null};
                if (!demo && !offline)
                {
                    var github=accounts.Github(origin);
                    using var lookup=CancellationTokenSource.CreateLinkedTokenSource(token);
                    lookup.CancelAfter(TimeSpan.FromSeconds(6));
                    try
                    {
                        var number=await github.MergedPull(hash,lookup.Token);
                        if (number!=null && github==accounts.Github(origin))
                            return new {number,repo=origin,source="github",github.AccountId};
                    }
                    catch (ReviewException) { /* Try an already verified Git merge below. */ }
                    catch (OperationCanceledException) when (!token.IsCancellationRequested) { }
                }
                token.ThrowIfCancellationRequested();
                return new {number=refs.KnownMerge(sha,hash),repo=origin,source=demo?"demo":"git"};
            },token));
        app.MapGet("/api/commit/file",(string sha,string id,string path,CancellationToken token)=>
            Read(()=>CommitReview.Patch(git,Snapshot(sha),id,path),token));

        app.MapGet("/api/reviews",()=>Configuration());
        if(!offline && accounts.Repositories.Any())
            app.MapGet("/api/reviews/avatar/{id:long}",accounts.Avatars.Get);
        app.MapGet("/api/pulls",(string sha,string repo,string? state,string? author,string? q,int? page,
            bool? refresh,bool? requested,CancellationToken token)=>Execute(demo && Local(repo) ? Work.LocalGit : Work.GitHub,
                ()=>List(Snapshot(sha),repo,state??"open",author,q,
                page??1,refresh==true,requested==true,token),token));
        // Bypass the GitHub semaphore for this local status lookup. Entries
        // live only while the corresponding request owns a slot.
        var reading=new System.Collections.Concurrent.ConcurrentDictionary<Guid,PullReadProgress>();
        app.MapGet("/api/pull/progress",(Guid progressId)=>
            Results.Ok(new { progress=reading.TryGetValue(progressId,out var state)?state.Snapshot():null }));
        app.MapGet("/api/pull",(string sha,string repo,int number,string source,string? knownDiff,Guid? progressId,CancellationToken token)=>
            Execute(ProviderWork(source),async ()=>{
                Snapshot(sha);
                if (number<=0) throw new ReviewException(400,"Invalid pull request number.");
                if (source!="github") return await LocalProvider(repo).Details(sha,number,token);
                var github=accounts.Github(repo);
                if (progressId is not Guid id) return await github.Details(number,token,knownDiff);
                var progress=new PullReadProgress();
                if (!reading.TryAdd(id,progress)) throw new ReviewException(409,"Duplicate review request.");
                try { return await github.Details(number,token,knownDiff,progress); }
                finally { reading.TryRemove(id,out _); }
            },token));
        app.MapGet("/api/pull/preview",(string sha,string repo,int number,string knownDiff,CancellationToken token)=>
            Execute(Work.LocalGit,()=> {
                Snapshot(sha);
                var preview=accounts.Github(repo).ReviewPreview(number,knownDiff);
                return Task.FromResult<object>(new { preview });
            },token));
        app.MapGet("/api/pull/file",(string sha,string repo,int number,string head,string path,CancellationToken token)=>
            Execute(Work.LocalGit,async ()=>await LocalProvider(repo).File(Snapshot(sha),number,head,path,token),token));
        GithubReviews? CommitSource(string sha,string repo,string source,int number,string head,string? id=null)
        {
            Snapshot(sha);
            if (number<=0 || head.Length is not (40 or 64) || !head.All(char.IsAsciiHexDigit) ||
                id!=null && (id.Length!=head.Length || !id.All(char.IsAsciiHexDigit)))
                throw new ReviewException(400,"Invalid pull request revision.");
            if (source=="github") return accounts.Github(repo);
            if (source!=(demo?"demo":"git")) throw new ReviewException(400,"Invalid pull request source.");
            return null;
        }
        var comparisons=new ReviewAnalysis(options);
        var timeline=new FileTimeline(git,options,comparisons,History);
        app.MapGet("/api/file-history",(string sha,string path,int? offset,bool? branch,string? previousPath,bool? stream,CancellationToken token)=>{
            if(stream==true&&branch!=true)
            {
                try {return Task.FromResult(timeline.StreamPage(Snapshot(sha),path,offset??0,token));}
                catch(ReviewException e){return Task.FromResult<IResult>(Results.Json(new {error=e.Message},statusCode:e.Status));}
                catch(ArgumentException){return Task.FromResult<IResult>(Results.BadRequest(new {error="Invalid file or offset."}));}
            }
            return Read(()=>{
                Snapshot(sha);
                var published=revisions.MainSnapshot;
                var tip=branch==true ? published.Sha : sha;
                CommitReview.ValidatePath(path);
                // Before merge the branch usually still has the old name.
                if (branch==true && previousPath!=null && !FileHistory.HasBlob(git,tip,path)) path=previousPath;
                return timeline.Page(sha,tip,null,path,offset??0,token,branch:published.Branch);
            },token);
        });
        app.MapPost("/api/pull/history",(HttpRequest request,string sha,string repo,string source,int number,
            string head,string path,int? offset,string? accountId,bool? full,string? through,CancellationToken token)=>Execute(ProviderWork(source),async ()=>{
                RequireSession(request);
                CommitReview.ValidatePath(path);
                if (!Local(repo)) throw new ReviewException(400,"Open this repository locally to read its file history.");
                var github=CommitSource(sha,repo,source,number,head,through);
                var published=revisions.MainSnapshot;
                if (github==null)
                {
                    var provider=LocalProvider(repo);
                    var (from,to)=await provider.CommitRange(published.Sha,number,head,token);
                    if (full==true && through!=null)
                    {
                        await provider.VerifyCommit(published.Sha,number,head,through,token);
                        to=through;
                    }
                    return timeline.Page(sha,to,full==true?null:from,path,offset??0,token,branch:published.Branch);
                }
                if (accountId!=null && github.AccountId!=accountId)
                    throw new ReviewException(409,"The review account changed. Refresh the review.");
                var range=await github.FileRange(number,head,git,revisions,token);
                if (full==true && through!=null) await github.VerifyCommit(number,head,through,token);
                var page=full==true
                    ? timeline.Page(sha,through??head,null,path,offset??0,token,github.ComparisonScope,branch:published.Branch)
                    : timeline.Page(sha,head,range.Exclude,path,offset??0,token,github.ComparisonScope,range.Members,published.Branch);
                if (github!=accounts.Github(repo))
                    throw new ReviewException(409,"The review account changed. Refresh the review.");
                return page;
            },token));
        app.MapGet("/api/file-history/diff",(string sha,Guid? from,Guid to,CancellationToken token)=>
            Read(()=>timeline.Diff(Snapshot(sha),from,to,
                scope=>origin!=null && accounts.Github(origin).ComparisonScope==scope,graph(sha),token),token));
        var sources=new ReviewSources();
        app.MapGet("/api/review/compare",(string sha,string path,string? id,int? number,string? head,
            string? repo,string? source,string? accountId,CancellationToken token)=>Execute(ProviderWork(number!=null?source:null),async ()=>{
                Snapshot(sha);
                GithubReviews? github=null;
                GitPulls? local=null;
                bool isOrigin=true;
                if (number is {} n)
                {
                    if (repo==null || head==null || source==null) throw new ReviewException(400,"Select a pull request.");
                    isOrigin=Local(repo);
                    github=CommitSource(sha,repo,source,n,head,id);
                    if (github==null) local=LocalProvider(repo);
                    else if (accountId!=null && github.AccountId!=accountId)
                        throw new ReviewException(409,"The review account changed. Refresh the review.");
                }
                else if (id==null) throw new ReviewException(400,"Select a commit.");
                var (pair,files)=await sources.Read(git,sha,path,id,number,head,local,github,isOrigin,options.MaxKiB,token);
                var result=comparisons.Analyze(pair,isOrigin?graph(pair.AfterSha)??graph(sha):null,git,files,token);
                if (github!=null && github!=accounts.Github(repo!))
                    throw new ReviewException(409,"The review account changed. Refresh the review.");
                return result;
            },token));
        app.MapGet("/api/pull/commits",(string sha,string repo,string source,int number,string head,int? page,CancellationToken token)=>
            Execute(ProviderWork(source),async ()=>{
                if (page<1) throw new ReviewException(400,"Invalid commit page.");
                var provider=CommitSource(sha,repo,source,number,head);
                return provider!=null ? await provider.Commits(number,head,page??1,token)
                    : await LocalProvider(repo).Commits(sha,number,head,page??1,token);
            },token));
        app.MapGet("/api/pull/commit",(string sha,string repo,string source,int number,string head,string id,CancellationToken token)=>
            Execute(ProviderWork(source),async ()=>{
                var provider=CommitSource(sha,repo,source,number,head,id);
                if (provider!=null) return await provider.PullCommitDetails(number,head,id,token);
                var tip=await LocalProvider(repo).VerifyCommit(sha,number,head,id,token);
                return CommitReview.Details(git,tip,id);
            },token));
        app.MapGet("/api/pull/commit/file",(string sha,string repo,string source,int number,string head,string id,string path,CancellationToken token)=>
            Execute(Work.LocalGit,async ()=>{
                if (CommitSource(sha,repo,source,number,head,id)!=null)
                    throw new ReviewException(400,"GitHub commit patches are included in the commit response.");
                var tip=await LocalProvider(repo).VerifyCommit(sha,number,head,id,token);
                return CommitReview.Patch(git,tip,id,path);
            },token));
        void RequireSession(HttpRequest request)
        {
            if (!LocalSession.Valid(request,serverId))
                throw new ReviewException(403,"Open this review in CodeAtlas to continue.");
        }
        app.MapGet("/api/tools",(string sha,CancellationToken token)=>Execute(Work.GitHub,async ()=>{
            Snapshot(sha);
            try { return await accounts.Status(token); }
            finally { report(DiagnosticReport.EventKind.AccountsChecked,null); }
        },token));
        app.MapPost("/api/tools/account",(HttpContext context,string sha,GithubAccount account,CancellationToken token)=>
            Execute(Work.GitHub,async ()=>{
                RequireSession(context.Request);
                Snapshot(sha);
                object result;
                try { result=await accounts.Select(account,token); }
                finally { report(DiagnosticReport.EventKind.AccountsChecked,null); }
                Interlocked.Exchange(ref gitUntil,0);
                return result;
            },token));
        // Releasing a speculative request must not wait behind GitHub calls.
        app.MapPost("/api/revision/release",(HttpRequest request,string id,Guid client,long order)=>{
            if (!LocalSession.Valid(request,serverId)) return Results.StatusCode(403);
            if (client==Guid.Empty || order<=0 || id.Length is not (40 or 64) || !id.All(char.IsAsciiHexDigit))
                return Results.BadRequest(new {error="Invalid review selection."});
            revisions.Release(client,order,id);
            return Results.Ok(new {released=true});
        });
        app.MapPost("/api/revision",(HttpContext context,string sha,string id,int? number,string? repo,string? source,
            string? branch,bool? remote,bool? keepSource,Guid? client,long? order,string? pullHead,
            CancellationToken token)=>Execute(ProviderWork(number!=null?source:null),async ()=>{
                RequireSession(context.Request);
                Snapshot(sha);
                if (client.HasValue!=order.HasValue || client==Guid.Empty || order<=0)
                    throw new ReviewException(400,"Invalid review selection.");
                if (id.Length!=sha.Length || !id.All(char.IsAsciiHexDigit)) throw new ReviewException(400,"Invalid revision.");
                GithubReviews? provider=null;
                if (pullHead!=null && number==null) throw new ReviewException(400,"Select a pull request.");
                if(branch!=null)
                {
                    if(number!=null||remote==null)throw new ReviewException(400,"Choose one branch or PR.");
                    id=Branches.Resolve(git,branch,remote.Value,id);
                }
                else if (number is {} n)
                {
                    if (repo==null || !Local(repo) || n<=0) throw new ReviewException(400,"Indexing requires the current repository.");
                    if (pullHead!=null)
                    {
                        provider=CommitSource(sha,repo,source??"",n,pullHead,id);
                        if (provider!=null) await provider.VerifyCommit(n,pullHead,id,token);
                        else await LocalProvider(repo).VerifyCommit(sha,n,pullHead,id,token);
                    }
                    else
                    {
                        if (source=="github") provider=accounts.Github(repo);
                        string expected=provider!=null ? await provider.Revision(n,token)
                            : await LocalProvider(repo).Revision(sha,n,token);
                        if (id!=expected) throw new ReviewException(409,"PR changed. Refresh the diff before opening this revision.");
                    }
                }
                else if (!revisions.HistoryVerified(sha,id)) id=CommitReview.Resolve(git,sha,id);
                await revisions.Open(id,number,token,keepSource==true?sha:null,provider,client,order,
                    historySource:number==null && branch==null ? sha : null,pullHead:pullHead);
                return new {sha=id};
            },token));
        app.MapPost("/api/pull/comment",(HttpContext context,string sha,string repo,int number,
            CommentRequest input,CancellationToken token)=>Execute(Work.GitHub,async ()=>{
                RequireSession(context.Request);
                Snapshot(sha);
                if (string.IsNullOrWhiteSpace(input.Head) || string.IsNullOrWhiteSpace(input.Path) ||
                    string.IsNullOrWhiteSpace(input.Body) || input.Side is not ("LEFT" or "RIGHT") || input.Line<=0)
                    throw new ReviewException(400,"Choose a line in the diff and enter a comment.");
                return await accounts.Publish(repo,input.AccountId,github=>
                    github.Comment(number,input.Head,input.Path,input.Line,input.Side,input.Body.Trim(),token),token);
            },token));
        app.MapPost("/api/pull/review",(HttpContext context,string sha,string repo,int number,
            DecisionRequest input,CancellationToken token)=>Execute(Work.GitHub,async ()=>{
                RequireSession(context.Request);
                Snapshot(sha);
                return await accounts.Publish(repo,input.AccountId,github=>github.Decide(number,input,token),token);
            },token));
        app.MapPost("/api/pull/reply",(HttpContext context,string sha,string repo,int number,
            ReplyRequest input,CancellationToken token)=>Execute(Work.GitHub,async ()=>{
                RequireSession(context.Request);
                Snapshot(sha);
                if(string.IsNullOrWhiteSpace(input.Head))throw new ReviewException(400,"Choose a PR revision.");
                return await accounts.Publish(repo,input.AccountId,github=>github.Reply(number,input,token),token);
            },token));
    }
}
