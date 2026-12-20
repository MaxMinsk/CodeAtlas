using System.Net;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.RegularExpressions;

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
        string package=platform switch {
            "macos-arm64" or "macos-x64"=>"CodeAtlas-"+platform+".app.tar.gz",
            "windows-x64"=>"CodeAtlas-windows-x64.exe",
            _=>throw new ArgumentException()
        };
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
        string tag=release.GetProperty("tag_name").GetString()!;
        if (!Regex.IsMatch(tag,@"\Av[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}\z") ||
            release.GetProperty("draft").GetBoolean() || release.GetProperty("prerelease").GetBoolean())
            throw new InvalidDataException();
        var assets=release.GetProperty("assets").EnumerateArray()
            .Where(a=>Text(a,"state")=="uploaded").ToDictionary(a=>Text(a,"name"));
        string version=tag[1..];
        bool signed=assets.ContainsKey(package) && assets.ContainsKey(package+".sig");
        if (expected!=null)
        {
            if (!signed || version!=expected || destination==null || !Path.IsPathFullyQualified(destination))
                throw new InvalidOperationException();
            await Download(package+".sig","signature",8192);
            await Download(package,"package",512*1024*1024);
        }
        Console.WriteLine(JsonSerializer.Serialize(new {version,signed}));

        async Task Download(string name,string filename,long limit)
        {
            var asset=assets[name];
            long size=asset.GetProperty("size").GetInt64();
            if (size<=0 || size>limit) throw new InvalidDataException();
            var target=Path.Combine(destination!,filename);
            if (await github.Cli(token) is {} gh)
            {
                var result=await RunCli(gh,["release","download",tag,"--repo","github.com/"+UpdatesRepo,
                    "--pattern",name,"--output",target],null,TimeSpan.FromMinutes(3),token);
                if (result.ExitCode!=0) throw new IOException();
            }
            else
            {
                using var request=new HttpRequestMessage(HttpMethod.Get,ApiRoot+"repos/"+UpdatesRepo+
                    "/releases/assets/"+asset.GetProperty("id").GetInt64());
                request.Headers.UserAgent.ParseAdd("CodeAtlas/1.0");
                request.Headers.Accept.ParseAdd("application/octet-stream");
                request.Headers.Authorization=github.selected!=null ? await github.AccountAuthorization(token) :
                    new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer",github.accessToken);
                using var response=await Http.SendAsync(request,HttpCompletionOption.ResponseHeadersRead,token);
                // Never forward credentials to GitHub's asset storage.
                using var storage=new HttpClient(new HttpClientHandler { AllowAutoRedirect=false });
                using var redirected=response.StatusCode==HttpStatusCode.Found &&
                    response.Headers.Location is {IsAbsoluteUri:true,Scheme:"https"} url &&
                    url.Host.EndsWith(".githubusercontent.com",StringComparison.OrdinalIgnoreCase)
                    ? await storage.GetAsync(url,HttpCompletionOption.ResponseHeadersRead,token) : null;
                var payload=redirected??response;
                payload.EnsureSuccessStatusCode();
                using var output=File.Open(target,FileMode.CreateNew,FileAccess.Write);
                using var input=await payload.Content.ReadAsStreamAsync(token);
                byte[] buffer=new byte[81920];
                int count;
                while ((count=await input.ReadAsync(buffer,token))>0)
                {
                    if (output.Length+count>size) throw new InvalidDataException();
                    await output.WriteAsync(buffer.AsMemory(0,count),token);
                }
            }
            using var file=File.OpenRead(target);
            if (file.Length!=size || Text(asset,"digest")!="sha256:"+Convert.ToHexStringLower(SHA256.HashData(file)))
                throw new InvalidDataException();
        }
    }
}
