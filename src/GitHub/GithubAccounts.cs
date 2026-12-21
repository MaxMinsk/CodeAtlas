using System.ComponentModel;
using System.Diagnostics;
using System.Net.Http.Headers;
using System.Text;
using System.Text.RegularExpressions;

record GithubAccount(string Mode,string Login);
// Safe to include in diagnostic exports. Never copy CLI output or identities here.
record AccountCheck(string GhStatus="notChecked",int GhAccountCount=0,int GhUnverifiedCount=0,
    string GitStatus="notChecked",int GitAccountCount=0,bool EnvironmentOverride=false,
    string Access="notChecked",DateTimeOffset? CheckedAt=null);
record LocalTools(string? Git,string? Gh,string? Manager,GithubAccount[] Accounts,AccountCheck Check);

internal sealed partial class GithubReviews
{
    private readonly GithubAccount? selected;
    private readonly SemaphoreSlim accountLock=new(1);
    private AuthenticationHeaderValue? authorization;
    private sealed record Reviewer(string Login,long? AvatarId);
    private Reviewer? reviewer;
    private static bool Login(string value) =>
        Regex.IsMatch(value,@"\A[A-Za-z0-9][A-Za-z0-9_-]{0,38}\z");

    // All subprocesses run outside of the checkout, with prompts disabled.
    // Only version strings and validated login names can enter a tools response.
    private static async Task<string?> Probe(string command,string[] args,CancellationToken token,bool savedGh=false)
    {
        try
        {
            var result=await RunCli(command,args,null,TimeSpan.FromSeconds(savedGh?15:6),token,savedGh);
            return result.ExitCode==0?result.Output.Trim():null;
        }
        catch (Exception e) when (!token.IsCancellationRequested &&
            e is Win32Exception or IOException or OperationCanceledException) { return null; }
    }

    public static async Task<LocalTools> Tools(bool listAccounts,CancellationToken token)
    {
        var git=Probe("git",["--version"],token);
        var gh=Probe("gh",["--version"],token);
        var manager=Probe("git",["credential-manager","--version"],token);
        await Task.WhenAll(git,gh,manager);
        var accounts=new List<GithubAccount>();
        int unverified=0;
        async Task<string?> ListAccounts(bool available,string command,string[] args,bool savedGh=false)
        {
            if (!listAccounts || !available) return null;
            return await Probe(command,args,token,savedGh);
        }
        var gitList=ListAccounts(manager.Result!=null,"git",["credential-manager","github","list","--no-ui"]);
        var ghList=ListAccounts(gh.Result!=null,"gh",["auth","status","--hostname","github.com","--json","hosts",
            "--jq",".hosts[\"github.com\"][]? | [.login,.state] | @tsv"],savedGh:true);
        await Task.WhenAll(gitList,ghList);
        foreach (var name in (gitList.Result??"").Split('\n',StringSplitOptions.TrimEntries))
            if (Login(name)) accounts.Add(new("git",name));
        foreach (var line in (ghList.Result??"").Split('\n',StringSplitOptions.RemoveEmptyEntries))
        {
            var fields=line.TrimEnd('\r').Split('\t');
            if (fields.Length!=2 || fields[1]!="success" || !Login(fields[0])) { unverified++; continue; }
            accounts.Add(new("gh",fields[0]));
        }
        var distinct=accounts.DistinctBy(a=>(a.Mode,a.Login.ToUpperInvariant())).ToArray();
        string Status(string? version,string? result) => !listAccounts?"disabled":version==null?"unavailable":
            result==null?"failed":result.Length==0?"empty":"ok";
        var check=new AccountCheck(unverified>0?"partial":Status(gh.Result,ghList.Result),distinct.Count(a=>a.Mode=="gh"),unverified,
            Status(manager.Result,gitList.Result),distinct.Count(a=>a.Mode=="git"),
            new[]{"GH_TOKEN","GITHUB_TOKEN"}.Any(key=>!string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable(key))),
            CheckedAt:DateTimeOffset.UtcNow);
        static string? Version(string? value)=>value?.Split('\n')[0].Trim();
        return new(Version(git.Result),Version(gh.Result),Version(manager.Result),distinct,check);
    }

    // A selected identity is private to this GitHub provider. Never change the
    // system-wide active account or send an authorization header to a redirect.
    private async Task<AuthenticationHeaderValue> AccountAuthorization(CancellationToken token)
    {
        await accountLock.WaitAsync(token);
        try
        {
            if(authorization!=null)return authorization;
            var account=selected!;
            if(account.Login!=""&&!Login(account.Login))throw new ReviewException(400,"Invalid GitHub account.");
            string? value=null;
            if(account.Mode=="git")
            {
                string user=account.Login==""?"":"username="+account.Login+"\n";
                var result=await RunCli("git",["-c","credential.interactive=false","credential","fill"],
                    $"protocol=https\nhost=github.com\npath={repository}.git\n{user}\n",TimeSpan.FromSeconds(10),token);
                if(result.ExitCode==0)
                    value=result.Output.Split('\n',StringSplitOptions.TrimEntries)
                        .FirstOrDefault(line=>line.StartsWith("password=",StringComparison.Ordinal))?[9..];
            }
            else if(account.Mode=="gh"&&account.Login!="")
                value=await Probe("gh",["auth","token","--hostname","github.com","--user",account.Login],token,savedGh:true);
            if(string.IsNullOrEmpty(value)||!Regex.IsMatch(value,@"\A[A-Za-z0-9_.~+/-]+=*\z"))
                throw new ReviewException(401,"No usable GitHub sign-in for this account. Check Project settings → Git & GitHub.");
            return authorization=new AuthenticationHeaderValue("Bearer",value);
        }
        finally {accountLock.Release();}
    }

    public async Task<string> Identity(CancellationToken token)
    {
        // An explicitly selected account or environment token is pinned to
        // this provider. The system's active CLI account may change externally.
        if(Volatile.Read(ref reviewer) is {} known && await Cli(token)==null)return known.Login;
        var user=(await Request("user",token)).Body;
        string login=Text(user,"login");
        if(!Login(login)||selected is {Login.Length:>0} && !login.Equals(selected.Login,StringComparison.OrdinalIgnoreCase))
            throw new ReviewException(403,"GitHub returned a different account. Check the selected sign-in.");
        var first=Interlocked.CompareExchange(ref reviewer,new Reviewer(login,avatars?.Observe(user)),null);
        if(first!=null&&!first.Login.Equals(login,StringComparison.OrdinalIgnoreCase))
            throw new ReviewException(409,"The active GitHub user changed. Select a review account in Project settings or restart CodeAtlas.");
        return login;
    }

    public async Task CheckAccess(CancellationToken token) =>
        _=await Request(repositoryPath+"/pulls?state=open&per_page=1",token);

    // This is used only by the isolated PR cache after the origin and any URL
    // rewrites have been checked. Never change the active CLI user or Git config.
    internal async Task ConfigureReviewFetch(ProcessStartInfo info,string url,CancellationToken token)
    {
        if (url!="https://github.com/"+repository+".git" || await AuthMode(token)=="anonymous")
            throw new ReviewException(409,"The selected GitHub repository changed. Refresh the review.");
        void Config(string setting)
        {
            info.ArgumentList.Add("-c");
            info.ArgumentList.Add(setting);
        }
        Config("credential.helper=");
        Config("http."+url+".extraHeader=");
        if (await Cli(token)!=null)
        {
            // The unpinned API provider uses the active GitHub CLI account.
            Config("credential.helper=!gh auth git-credential");
            return;
        }
        // A pinned gh/Git account may be different from the CLI default. Reuse
        // the API sign-in for this HTTPS request only. Keep it out of argv.
        var value=selected!=null ? (await AccountAuthorization(token)).Parameter : accessToken;
        if (string.IsNullOrWhiteSpace(value))
            throw new ReviewException(401,"Select a review account in Project settings → Git & GitHub.");
        info.Environment["CODEATLAS_REVIEW_AUTH"]="Authorization: Basic "+
            Convert.ToBase64String(Encoding.UTF8.GetBytes("x-access-token:"+value));
        info.ArgumentList.Add("--config-env=http."+url+".extraHeader=CODEATLAS_REVIEW_AUTH");
    }
}
