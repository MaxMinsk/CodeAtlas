// Local desktop mode has one reviewer per process. A network host must
// resolve the reviewer per authenticated request instead of sharing this object.
sealed class LocalReviewAccounts
{
    private readonly System.Collections.Concurrent.ConcurrentDictionary<string,GithubReviews> providers=new(StringComparer.OrdinalIgnoreCase);
    private readonly SemaphoreSlim publishing=new(1);
    private readonly string? origin;
    private readonly bool demo;
    private readonly bool offline;
    private readonly Options options;
    public IEnumerable<string> Repositories => providers.Keys;

    public LocalReviewAccounts(string? origin,string login,Options options)
    {
        this.origin=origin;
        this.options=options;
        demo=options.Demo;
        offline=options.Offline;
        if (!offline)
        {
            if (origin!=null && !demo) providers.TryAdd(origin,new GithubReviews(origin,
                options.GithubGitAuth?new GithubAccount("git",login):null));
            foreach (var name in options.ReviewRepos)
                providers.TryAdd(name,new GithubReviews(name));
        }
    }

    public GithubReviews Github(string name) => providers.TryGetValue(name,out var provider) ? provider :
        throw new ReviewException(404,"Choose one of the configured repositories.");

    public Task<object> Status(CancellationToken token) => Describe(null,token);

    public async Task<object> Select(GithubAccount account,CancellationToken token)
    {
        await publishing.WaitAsync(token);
        try { return await Describe(account,token); }
        finally { publishing.Release(); }
    }

    public async Task<ReviewComment> Publish(string repo,string? accountId,
        Func<GithubReviews,Task<ReviewComment>> publish,CancellationToken token)
    {
        await publishing.WaitAsync(token);
        try
        {
            var github=Github(repo);
            if(accountId!=github.AccountId)
                throw new ReviewException(409,"GitHub account changed. Reload the PR before publishing.");
            return await publish(github);
        }
        finally { publishing.Release(); }
    }

    private async Task<object> Describe(GithubAccount? change,CancellationToken token)
    {
        bool enabled=!demo&&!offline&&origin!=null;
        var tools=await GithubReviews.Tools(enabled,token);
        string? account=null,message=null;
        string mode=demo?"demo":offline?"offline":"anonymous";
        if(change!=null && (!enabled||!tools.Accounts.Contains(change)))
            throw new ReviewException(400,"Choose a GitHub account from the available accounts.");
        if(enabled)
        {
            var provider=change==null?Github(origin!):new GithubReviews(origin!,change);
            mode=provider.AuthMode;
            if(mode!="anonymous")
            {
                try
                {
                    account=await provider.Identity(token);
                    await provider.CheckAccess(token);
                    if(change!=null)
                    {
                        providers[origin!]=provider;
                    }
                    message="GitHub API connected. GitHub checks write permission when you publish.";
                }
                catch(ReviewException e) when(change==null){ message=e.Message; }
            }
            else message="Read-only. Select an account or sign in with GitHub CLI and restart CodeAtlas.";
        }
        else message=demo?"Demo comments stay in this browser tab.":offline?"GitHub access is disabled by --offline.":"No GitHub origin configured.";
        var usage=SnapshotStore.ReviewUsage(options);
        return new {tools.Git,tools.Gh,tools.Manager,repository=origin,mode,account,tools.Accounts,
            cacheUsedBytes=usage.Bytes,cacheEntries=usage.Entries,cacheEnabled=!options.NoCache,
            canSwitch=enabled&&tools.Accounts.Length>0,message,cacheLimitBytes=SnapshotStore.DeltaBudget};
    }
}
