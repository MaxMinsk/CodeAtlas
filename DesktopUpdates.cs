using System.Net;
using System.Text.Json;

internal sealed partial class GithubReviews
{
    // This operation runs in a separate launcher child, never in an editor's HTTP API.
    // Neither the repository nor any download URL is supplied by a webview.
    private const string UpdatesRepo="MaxMinsk/CodeAtlas";
    public static async Task RunUpdateCommand(string[] args)
    {
        if (args is ["--desktop-update-accounts"])
        {
            var tools=await Tools(true,CancellationToken.None);
            Console.WriteLine(JsonSerializer.Serialize(tools.Accounts,JsonSerializerOptions.Web));
            return;
        }
        GithubAccount? account=null;
        if (args is [..,"--account",var mode,var login])
        {
            if (mode is not ("gh" or "git") || !Login(login)) throw new ArgumentException();
            account=new(mode,login);
            args=args[..^3];
        }
        if (args.Length is not (2 or 4)) throw new ArgumentException();
        await DesktopUpdate(args[1],args.ElementAtOrDefault(2),args.ElementAtOrDefault(3),account);
    }

    private static async Task DesktopUpdate(string platform,string? expected,string? destination,GithubAccount? account)
    {
        string package=DesktopRelease.PackageFor(platform);
        using var timeout=new CancellationTokenSource(TimeSpan.FromMinutes(4));
        var token=timeout.Token;
        var github=new GithubReviews(UpdatesRepo,account);
        // The explicitly chosen account is also used for both asset downloads.
        // A stale selection must never silently fall back to the work identity.
        if(account!=null) await github.Identity(token);
        const string endpoint="repos/"+UpdatesRepo+"/releases/latest";
        JsonElement release;
        try { release=(await github.Request(endpoint,token)).Body; }
        catch (ReviewException) when (account==null)
        {
            github=new GithubReviews(UpdatesRepo,new GithubAccount("git",""));
            release=(await github.Request(endpoint,token)).Body;
        }
        var latest=new DesktopRelease(release,package);
        if (expected!=null)
            foreach (var asset in latest.Plan(expected,destination))
                await Download(asset);
        Console.WriteLine(JsonSerializer.Serialize(new {version=latest.Version,signed=latest.HasPair}));

        async Task Download(DesktopRelease.Asset asset)
        {
            if (await github.Cli(token) is {} gh)
            {
                var result=await RunCli(gh,["release","download",latest.Tag,"--repo","github.com/"+UpdatesRepo,
                    "--pattern",asset.Name,"--output",asset.Target],null,TimeSpan.FromMinutes(3),token);
                if (result.ExitCode!=0) throw new IOException();
            }
            else
            {
                using var request=new HttpRequestMessage(HttpMethod.Get,ApiRoot+"repos/"+UpdatesRepo+
                    "/releases/assets/"+asset.Id);
                request.Headers.UserAgent.ParseAdd("CodeAtlas/1.0");
                request.Headers.Accept.ParseAdd("application/octet-stream");
                await github.AuthorizeRequest(request,token);
                using var response=await Http.SendAsync(request,HttpCompletionOption.ResponseHeadersRead,token);
                // Never forward credentials to GitHub's asset storage.
                using var storage=new HttpClient(new HttpClientHandler { AllowAutoRedirect=false });
                using var redirected=response.StatusCode==HttpStatusCode.Found &&
                    response.Headers.Location is {IsAbsoluteUri:true,Scheme:"https"} url &&
                    url.Host.EndsWith(".githubusercontent.com",StringComparison.OrdinalIgnoreCase)
                    ? await storage.GetAsync(url,HttpCompletionOption.ResponseHeadersRead,token) : null;
                var payload=redirected??response;
                payload.EnsureSuccessStatusCode();
                using var output=File.Open(asset.Target,FileMode.CreateNew,FileAccess.Write);
                using var input=await payload.Content.ReadAsStreamAsync(token);
                byte[] buffer=new byte[81920];
                int count;
                while ((count=await input.ReadAsync(buffer,token))>0)
                {
                    if (output.Length+count>asset.Size) throw new InvalidDataException();
                    await output.WriteAsync(buffer.AsMemory(0,count),token);
                }
            }
            using var file=File.OpenRead(asset.Target);
            asset.Verify(file);
        }
    }
}
