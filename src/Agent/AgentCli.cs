using System.Diagnostics;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;

sealed class AgentCli(AgentOptions request,GitSource git)
{
    const string Help="""
        CodeAtlas agent COMMAND [value] [--repo DIR]    JSON on stdout, positions start at 1

        Show in CodeAtlas Desktop
          open [DIR]                        focus a project or open it at HEAD
          file PATH [--line N --column N --end-line N]
          changes [PATH] [--view all|staged|unstaged|branch] [--base REF]
          assembly [NAME]                   focus a Unity assembly on the map
          pr NUMBER [--file PATH --line N]  show a pull request
          commit SHA [--file PATH]          show a commit
          --link prints the route without opening it. --browser uses a running web UI.
          --desktop-bin PATH overrides Desktop discovery in development.

        Read the C# graph without opening a window
          --local                           overlay current edits and new files on HEAD
          --snapshot ID                     reuse a live local snapshot without checking edits
          diagnostics [ASSEMBLY] [--file PATH]   coverage, diagnostic sites and skipped files
          impact NAME                       usages, implementations and upstream callers
          check                             changed symbols, signatures and impact in one snapshot
          impact --changed                  deduplicated changes, callers and affected tests
            [--normalized]                  one members page with caller and test roles
            [--file PATH] [--depth 1..4]    defaults to local edits and depth 3
            [--base REF --ref REF]          compare two commits instead
          trace FROM TO                     shortest static call path, --depth 1..12
          --compact                         shorter trace, calls, callers and impact edges
          --table                           JSON rows with shared columns and file paths
                                            implies --compact, combines changed callers/tests
                                            omits timings (see docs/agent.md)
          --to-file PATH --to-line N --to-column N  disambiguate the trace destination
          context NAME [--budget 4000]      bounded symbol context (approximate tokens)
          changed-symbols                   compare local edits to HEAD (default)
          changed-symbols --base REF --ref REF   compare two committed snapshots
          index                             build or reuse the index
          status                            check for a running project, never start a build
          wait-ready [--timeout SECONDS]    wait for a matching index (default 300 seconds)
          search QUERY [--scope symbols|files|text|all]
          outline PATH | snippet PATH [--line N]
          definition | usages | implementations | calls | callers
              NAME [--file PATH --line N] or --file PATH --line N --column N
          assemblies [NAME]                 list assemblies or show direct dependencies
          --ref REF defaults to HEAD. --limit 1..100 --offset N --depth 1..4 (calls/callers)
          --port N pins a running backend. --standalone uses the disk cache without a server.
          --unity | --unity-refs DIR | --plain | --cache-dir DIR imply --standalone.

        Read the working tree without indexing
          diff [--view all|staged|unstaged|branch] [--base REF] [--file PATH]
          comments [FILE]                   pending local notes for this branch
          comments FILE --history           latest 3 summaries, --limit 1..5 and --offset N
          comments [FILE] --search TEXT     search local questions, replies, excerpts and paths
          comments FILE --thread ID         one complete local discussion
          questions [PR|ID]                 private PR questions, optional number, owner/repo#N or pr-... ID
          reply ID --body TEXT              append a local agent reply without resolving
        """;
    static readonly HttpClient Http=new(new HttpClientHandler {AllowAutoRedirect=false,UseProxy=false}){Timeout=TimeSpan.FromMinutes(30)};
    static readonly JsonSerializerOptions Json=JsonSerializerOptions.Web;
    public static async Task<int> Run(string[] args)
    {
        if(args.Length==0||args is ["help"] or ["--help"] or ["-h"]){Console.WriteLine(Help);return 0;}
        using var output=new StreamWriter(Console.OpenStandardOutput(),new UTF8Encoding(false)){AutoFlush=true};
        Console.SetOut(TextWriter.Null);
        AgentCli? cli=null;
        var start=Stopwatch.GetTimestamp();
        try
        {
            using var metrics=new AgentMetrics();
            var options=AgentOptions.Parse(args,Environment.GetEnvironmentVariable("ATLAS_START_DIR")??Environment.CurrentDirectory);
            cli=new AgentCli(options,GitSource.OpenDirectory(options.Folder));
            var result=metrics.Result(await cli.Execute());
            cli.stage="output";
            if(options.Table)AgentTable.Format(result);
            output.WriteLine(result.ToJsonString(Json));
            return 0;
        }
        catch(ArgumentException ex){cli?.LogFailure(ex,start,2);output.WriteLine(JsonSerializer.Serialize(AgentApi.Failure(ex),Json));return 2;}
        catch(Unavailable ex){
            cli?.LogFailure(ex,start,1);
            output.WriteLine(JsonSerializer.Serialize(new {ok=false,error=ex.Message,ex.Code,ex.LastState,retryAfterMs=1000},Json));
            return 1;
        }
        catch(Exception ex) when(ex is not OutOfMemoryException)
        {
            cli?.LogFailure(ex,start,1);
            output.WriteLine(JsonSerializer.Serialize(new {ok=false,error=ex.Message},Json));
            return 1;
        }
    }

    string stage="options";
    string? probeFailure;
    void LogFailure(Exception error,long start,int exitCode)
    {
        string failure=error switch {
            Unavailable {Code:"starting"}=>probeFailure??"starting",
            Unavailable ex=>ex.Code,
            AgentQuery.Ambiguous=>"ambiguous",
            _=>DiagnosticReport.Failure(error)??"other"
        };
        CliErrors.Append(git,new(DateTimeOffset.UtcNow,request.Command,stage,failure,
            (long)Stopwatch.GetElapsedTime(start).TotalMilliseconds,exitCode));
    }

    async Task<object> Execute()
    {
        if(request.IsCheckout){stage="checkout";return await Local();}
        if(request.IsNavigation){stage="desktop";return await Show();}
        var query=request.CreateQuery(git.Root);
        var reference=request.Reference;
        stage="revision";
        string sha=git.Resolve(reference);
        stage="discovery";
        if(request.IsProbe)return await Status(reference,sha);
        var live=request.Standalone?null:await Find();
        if(live!=null&&live.Info.GetProperty("sha").GetString()==sha){
            stage="request";
            return await SendQuery(live,sha,query);
        }
        if(live!=null&&live.Info.GetProperty("target").GetString()==sha&&!live.Info.GetProperty("failed").GetBoolean())
            throw new Unavailable("indexing","Indexing in progress. Check agent status and retry.");
        if(request.Port!=null||query.Snapshot!=null)throw new Unavailable(State(live,sha),"No matching live index. Check agent status and --ref.");
        stage="standalone";
        return await QueryStandalone(reference,sha,query);
    }

    static async Task<object> SendQuery(Server live,string sha,AgentQuery query)
    {
        using var message=new HttpRequestMessage(HttpMethod.Post,live.Url+"/api/agent/query?sha="+sha);
        message.Headers.Add("Origin",live.Url);
        message.Headers.Add("X-CodeAtlas-Session",live.Info.GetProperty("session").GetString());
        message.Content=new StringContent(JsonSerializer.Serialize(query,Json),Encoding.UTF8,"application/json");
        using var response=await Http.SendAsync(message);
        if((int)response.StatusCode==409)throw new IOException("Index changed. Retry the query.");
        var reply=await response.Content.ReadFromJsonAsync<JsonElement>();
        if(response.IsSuccessStatusCode)return reply;
        if(reply.TryGetProperty("error",out var error)){
            if(reply.TryGetProperty("candidates",out var matches)&&matches.ValueKind==JsonValueKind.Array)
                throw new AgentQuery.Ambiguous(matches.EnumerateArray().Cast<object>().ToArray(),
                    reply.TryGetProperty("nextOffset",out var page)&&page.ValueKind==JsonValueKind.Number?page.GetInt32():null);
            if((int)response.StatusCode==422)throw new IOException(error.GetString());
            throw new ArgumentException(error.GetString());
        }
        throw new IOException("The running app could not answer this query.");
    }

    async Task<object> QueryStandalone(string reference,string sha,AgentQuery query)
    {
        var options=new List<string>{"--repo",git.Root,"--ref",sha,"--offline"};
        if(request.CacheDirectory is {} cache)options.AddRange(["--cache-dir",cache]);
        if(request.UnityReferences is {} refs)options.AddRange(["--unity-refs",refs]);
        else if(request.Unity||!request.Plain&&git.Blobs(sha,x=>x.EndsWith(".asmdef",StringComparison.OrdinalIgnoreCase)||
            x.EndsWith("ProjectSettings/ProjectVersion.txt",StringComparison.Ordinal)).Count>0)options.Add("--unity-auto");
        var settings=Options.Parse(options.ToArray());
        if(request.Compare){
            var from=git.Resolve(request.Base!);
            var baseline=new IndexSession(git,settings,from,"base","agent");
            baseline.Publish(from);
            var revision=new IndexSession(git,settings,sha,reference,"agent",true);
            revision.Publish(sha,baseline.Current);
            return new {ok=true,sha,baseSha=from,source="standalone",cache=revision.DiskStatus.State,
                result=query.Run(revision.Current!,baseline.Current,git.ChangedPaths(from,sha),settings)};
        }
        var session=new IndexSession(git,settings,sha,reference,"agent");
        session.Publish(sha);
        var index=session.Current??throw new IOException("Index not available.");
        if(query.Local)return await new AgentWorktree(git,settings).Query(query,index,"standalone",default);
        return new {ok=true,sha,source="standalone",cache=session.DiskStatus.State,result=query.Run(index)};
    }

    sealed record Server(string Url,JsonElement Info);
    sealed class Unavailable(string code,string message,string? lastState=null):IOException(message)
    {
        public string Code=>code;
        public string? LastState=>lastState;
    }
    bool wrongProject;
    string State(Server? server,string sha)
    {
        if(server==null)return wrongProject?"wrong_project":"starting";
        var info=server.Info;
        if(info.GetProperty("failed").GetBoolean())return "failed";
        if(info.GetProperty("sha").GetString()==sha&&info.GetProperty("ready").GetBoolean())return "ready";
        return info.GetProperty("target").GetString()==sha?"indexing":"wrong_revision";
    }
    async Task<object> Status(string reference,string sha)
    {
        bool wait=request.Command=="wait-ready";
        using var deadline=new CancellationTokenSource(TimeSpan.FromSeconds(request.TimeoutSeconds));
        string code="starting";
        while(true){
            var live=await Find(deadline.Token);
            if(wait&&deadline.IsCancellationRequested)throw new Unavailable("timeout","Timed out waiting for the requested index.",code);
            if(wait)sha=git.Resolve(reference);
            code=State(live,sha);
            if(!wait||code=="ready"){
                var branch=git.Run("rev-parse","--symbolic-full-name","HEAD").Trim();
                var checkoutBranch=branch.StartsWith("refs/heads/",StringComparison.Ordinal)?branch[11..]:null;
                var status=live?.Info.EnumerateObject().Where(p=>p.Name!="session").ToDictionary(p=>p.Name,p=>p.Value);
                string? indexedRef=live?.Info.GetProperty("branch").GetString();
                string? indexedSha=live?.Info.GetProperty("sha").GetString();
                if(status!=null){
                    status["ready"]=JsonSerializer.SerializeToElement(code=="ready");
                    if(indexedRef=="HEAD"&&checkoutBranch!=null&&git.Resolve("HEAD")==indexedSha)
                        status["branch"]=JsonSerializer.SerializeToElement(checkoutBranch);
                }
                return new {ok=true,repository=git.Root,requested=sha,requestedRef=reference,checkoutBranch,detached=checkoutBranch==null,
                    indexedRef,indexedSha,code,ready=code=="ready",retryAfterMs=code=="ready"?0:1000,running=live!=null,server=live?.Url,status};
            }
            if(code is "failed" or "wrong_project" or "wrong_revision")throw new Unavailable(code,"Check the running project, index and --ref.");
            try{await Task.Delay(500,deadline.Token);}
            catch(OperationCanceledException){throw new Unavailable("timeout","Timed out waiting for the requested index.",code);}
        }
    }
    async Task<Server?> Find(CancellationToken token=default)
    {
        wrongProject=false;
        probeFailure=null;
        int[] ports=request.Port is int p?[p]:[Desktop.PreferredPort(git),5187];
        var servers=await Task.WhenAll(ports.Distinct().Select(Probe));
        return servers.FirstOrDefault(server=>server!=null);
        async Task<Server?> Probe(int port)
        {
            var url="http://127.0.0.1:"+port;
            try
            {
                using var timeout=CancellationTokenSource.CreateLinkedTokenSource(token);
                timeout.CancelAfter(1250);
                var data=await Http.GetFromJsonAsync<JsonElement>(url+"/api/agent/status",timeout.Token);
                if(data.ValueKind==JsonValueKind.Object&&data.TryGetProperty("project",out var id)&&
                    data.TryGetProperty("protocol",out var version)&&version.GetInt32()==3){
                    if(id.GetString()==git.RepositoryKey)return new(url,data);
                    if(request.Port!=null)wrongProject=true;
                }
                else if(request.Port!=null)probeFailure="protocol";
            }
            catch(Exception e) when(e is HttpRequestException or OperationCanceledException or JsonException or InvalidOperationException or FormatException){
                if(request.Port!=null)probeFailure=e is OperationCanceledException?"timeout":DiagnosticReport.Failure(e);
            }
            return null;
        }
    }

    async Task<object> Local()
    {
        if(request.Command=="questions")
            return LocalReview.Questions(git,request.QuestionSelector,request.Limit,request.Offset);
        if(request.Command=="reply"&&request.ReplyId().StartsWith("pr-",StringComparison.Ordinal))
            return await LocalReview.Answer(git,request.ReplyId(),request.Body);
        var file=request.FileIn(git.Root);
        var local=new LocalCheckout(git);
        var current=await local.Current(default);
        if(request.Command=="reply"){
            string id=request.ReplyId();
            var reply=await LocalReview.AgentReply(git,current,id,request.Body);
            return new {ok=true,current.Branch,current.Head,commentId=id,reply};
        }
        var limit=request.Limit;
        int offset=request.Offset;
        if(request.Command=="comments")
        {
            var notes=await LocalReview.Discussions(git,current,file,request.History,default);
            if(request.ThreadId is {} id)
            {
                var thread=notes.Find(n=>n.Id.Equals(id,StringComparison.OrdinalIgnoreCase))
                    ??throw new ArgumentException("Thread not found for this file. Check comments FILE --history.");
                return new {ok=true,current.Branch,thread};
            }
            if(request.History)
            {
                IEnumerable<object> results=request.DiscussionSearch is {} query
                    ?notes.Select(n=>DiscussionContext.Search(n,query)).OfType<DiscussionContext.Match>()
                    :notes.Select(DiscussionContext.Describe);
                var matches=results.ToList();
                var items=matches.Skip(offset).Take(limit).ToArray();
                int? nextOffset=offset+items.Length<matches.Count?offset+items.Length:null;
                return new {ok=true,current.Branch,file,total=matches.Count,nextOffset,items};
            }
            var pending=notes.Where(n=>n.Status=="pending").ToList();
            var page=pending.Skip(offset).Take(limit).ToArray();
            var related=DiscussionContext.ForPage(git,current,notes,page,default);
            return new {ok=true,current.Branch,current.Head,total=pending.Count,items=page,related};
        }
        var view=request.View();
        string basis=await local.Basis(current.Head,view,request.Base,default);
        var files=await local.Files(view,basis,default);
        if(file is {} path)
        {
            var entry=files.FirstOrDefault(e=>e.Path==path)??throw new ArgumentException("File is absent from this diff.");
            var patch=await local.Patch(entry,view,basis,false,2*1024*1024,default);
            var lines=patch.Split('\n');
            return new {ok=true,current.Branch,current.Head,basis,view,entry,total=lines.Length,lines=lines.Skip(offset).Take(limit)};
        }
        return new {ok=true,current.Branch,current.Head,basis,view,total=files.Length,items=files.Skip(offset).Take(limit)};
    }

    async Task<object> Show()
    {
        var args=request.CreateRoute(git.Root,git.Resolve);
        var route=string.Join("&",args.Select(pair=>pair.Key+"="+Uri.EscapeDataString(pair.Value)));
        var server=request.Link||request.Browser?await Find():null;
        var url=server?.Url;
        var link=url==null?null:url+"/#"+route;
        if(request.Link){
            bool? verified=null;
            var indexedSha=server?.Info.GetProperty("sha").GetString();
            if(request.Command=="file"&&indexedSha is {Length:40 or 64}&&indexedSha.All(char.IsAsciiHexDigit))
                verified=git.Run("--literal-pathspecs","ls-tree","-z",indexedSha,"--",args["file"]).StartsWith("100",StringComparison.Ordinal);
            return new {ok=true,project=git.Root,route="#"+route,url=link,verified,indexedSha};
        }
        if(request.Browser){
            if(link==null)throw new IOException("Start CodeAtlas for this repository first or use --port.");
            Process.Start(new ProcessStartInfo(link){UseShellExecute=true});
        }else{
            var pathToApp=request.DesktopBin??
                Path.GetFullPath(OperatingSystem.IsMacOS()?"../../MacOS/codeatlas-desktop":"../codeatlas-desktop.exe",AppContext.BaseDirectory);
            if(!File.Exists(pathToApp))throw new IOException("Desktop application not found. Supply --desktop-bin PATH or use --browser with a running server.");
            // A long-lived GUI must not keep the calling agent's stdout or stdin open.
            var start=new ProcessStartInfo(pathToApp){UseShellExecute=false,CreateNoWindow=true,
                RedirectStandardInput=true,RedirectStandardOutput=true,RedirectStandardError=true};
            start.ArgumentList.Add("--atlas-open");start.ArgumentList.Add(git.Root);start.ArgumentList.Add(route.Length==0?"project":route);
            Process.Start(start)?.Dispose();
        }
        return new {ok=true,requested=request.Command,project=git.Root,route="#"+route};
    }
}
