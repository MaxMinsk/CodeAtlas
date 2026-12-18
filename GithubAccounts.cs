using System.ComponentModel;
using System.Net.Http.Headers;
using System.Text.RegularExpressions;

record GithubAccount(string Mode,string Login);
record LocalTools(string? Git,string? Gh,string? Manager,GithubAccount[] Accounts);

internal sealed partial class GithubReviews
{
    private readonly GithubAccount? selected;
    private readonly SemaphoreSlim accountLock=new(1);
    private AuthenticationHeaderValue? authorization;
    private string? reviewer;
    private static bool Login(string value) =>
        Regex.IsMatch(value,@"\A[A-Za-z0-9][A-Za-z0-9-]{0,38}\z");

    // All subprocesses run outside of the checkout, with prompts disabled.
    // Only version strings and validated login names can enter a tools response.
    private static async Task<string?> Probe(string command,string[] args,CancellationToken token)
    {
        try
        {
            var result=await RunCli(command,args,null,TimeSpan.FromSeconds(6),token);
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
        void Add(string mode,string? names)
        {
            foreach(string name in (names??"").Split('\n',StringSplitOptions.TrimEntries))
                if(Login(name))accounts.Add(new(mode,name));
        }
        if(listAccounts && manager.Result!=null)
            Add("git",await Probe("git",["credential-manager","github","list","--no-ui"],token));
        if(listAccounts && gh.Result!=null)
            Add("gh",await Probe("gh",["auth","status","--hostname","github.com","--json","hosts",
                "--jq",".hosts[\"github.com\"][]?.login"],token));
        static string? Version(string? value)=>value?.Split('\n')[0].Trim();
        return new(Version(git.Result),Version(gh.Result),Version(manager.Result),accounts.Distinct().ToArray());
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
                value=await Probe("gh",["auth","token","--hostname","github.com","--user",account.Login],token);
            if(string.IsNullOrEmpty(value)||!Regex.IsMatch(value,@"\A[A-Za-z0-9_.~+/-]+=*\z"))
                throw new ReviewException(401,"No usable GitHub sign-in for this account. Check Settings → Git & GitHub.");
            return authorization=new AuthenticationHeaderValue("Bearer",value);
        }
        finally {accountLock.Release();}
    }

    public async Task<string> Identity(CancellationToken token)
    {
        // An explicitly selected account or environment token is pinned to
        // this provider. The system's active CLI account may change externally.
        if(Volatile.Read(ref reviewer) is {} known && cli.Value==null)return known;
        string login=Text((await Request("user",token)).Body,"login");
        if(!Login(login)||selected is {Login.Length:>0} && !login.Equals(selected.Login,StringComparison.OrdinalIgnoreCase))
            throw new ReviewException(403,"GitHub returned a different account. Check the selected sign-in.");
        var first=Interlocked.CompareExchange(ref reviewer,login,null);
        if(first!=null&&!first.Equals(login,StringComparison.OrdinalIgnoreCase))
            throw new ReviewException(409,"The active GitHub user changed. Select an account in Settings or restart CodeAtlas.");
        return login;
    }

    public async Task CheckAccess(CancellationToken token) =>
        _=await Request(repositoryPath+"/pulls?state=open&per_page=1",token);
}
