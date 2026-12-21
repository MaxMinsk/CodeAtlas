using System.Diagnostics;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;

sealed class AgentCli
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
          comments                          open local notes for the current checkout
          reply ID --body TEXT              append a local agent reply without resolving
        """;
    readonly Dictionary<string,string> flags=new(StringComparer.Ordinal);
    string command="",folder="",root="";
    string? value;
    GitSource git=null!;
    static readonly HttpClient Http=new(new HttpClientHandler {AllowAutoRedirect=false,UseProxy=false}){Timeout=TimeSpan.FromMinutes(30)};
    static readonly JsonSerializerOptions Json=JsonSerializerOptions.Web;
    static readonly string[] Switches=["--link","--browser","--standalone","--unity","--plain","--local","--compact","--changed","--normalized","--table"];
    static readonly string[] Arguments=["--repo","--file","--line","--column","--end-line","--limit","--offset","--scope",
        "--depth","--ref","--cache-dir","--unity-refs","--view","--base","--port","--desktop-bin","--body",
        "--budget","--to-file","--to-line","--to-column","--snapshot","--timeout"];

    public static async Task<int> Run(string[] args)
    {
        if(args.Length==0||args is ["help"] or ["--help"] or ["-h"]){Console.WriteLine(Help);return 0;}
        using var output=new StreamWriter(Console.OpenStandardOutput(),new UTF8Encoding(false)){AutoFlush=true};
        Console.SetOut(TextWriter.Null);
        try
        {
            using var metrics=new AgentMetrics();
            var cli=new AgentCli();
            var result=metrics.Result(await cli.Execute(args));
            if(cli.Has("--table"))AgentTable.Format(result);
            output.WriteLine(result.ToJsonString(Json));
            return 0;
        }
        catch(ArgumentException ex){output.WriteLine(JsonSerializer.Serialize(AgentApi.Failure(ex),Json));return 2;}
        catch(Unavailable ex){
            output.WriteLine(JsonSerializer.Serialize(new {ok=false,error=ex.Message,ex.Code,ex.LastState,retryAfterMs=1000},Json));
            return 1;
        }
        catch(Exception ex) when(ex is not OutOfMemoryException)
        {
            output.WriteLine(JsonSerializer.Serialize(new {ok=false,error=ex.Message},Json));
            return 1;
        }
    }

    bool Has(string flag)=>flags.ContainsKey(flag);
    string? Arg(string flag)=>flags.GetValueOrDefault(flag);
    int? Number(string flag,int min=1,int max=int.MaxValue)
    {
        if(!Has(flag))return null;
        if(int.TryParse(Arg(flag),out var n)&&n>=min&&n<=max)return n;
        throw new ArgumentException($"Invalid {flag}, expected {min}..{max}.");
    }
    string Relative(string path)
    {
        var name=Path.GetRelativePath(git.Root,Path.GetFullPath(path,folder)).Replace(Path.DirectorySeparatorChar,'/');
        if(!GitSource.ValidFilePath(name)||name.Split('/').Any(p=>p.Equals(".git",StringComparison.OrdinalIgnoreCase)))
            throw new ArgumentException("Choose a file inside this worktree.");
        return name;
    }
    string Required()=>!string.IsNullOrWhiteSpace(value)?value:throw new ArgumentException($"Missing argument for {command}.");

    async Task<object> Execute(string[] args)
    {
        command=args[0];
        string? destination=null;
        for(int i=1;i<args.Length;i++)
        {
            var arg=args[i];
            if(!arg.StartsWith("--")&&value==null){value=arg;continue;}
            if(command=="trace"&&!arg.StartsWith("--")&&destination==null){destination=arg;continue;}
            if(Has(arg))throw new ArgumentException("Duplicate option "+arg);
            if(Switches.Contains(arg))flags.Add(arg,"true");
            else if(Arguments.Contains(arg)&&i+1<args.Length&&!args[i+1].StartsWith("--"))flags.Add(arg,args[++i]);
            else throw new ArgumentException("Unknown argument or missing value: "+arg);
        }
        root=Environment.GetEnvironmentVariable("ATLAS_START_DIR")??Environment.CurrentDirectory;
        if(command=="open"&&value!=null&&Has("--repo"))throw new ArgumentException("Choose one project path.");
        if(command is "status" or "index" or "wait-ready"&&value!=null)throw new ArgumentException("Use --repo DIR for a project.");
        if(Has("--timeout")&&command!="wait-ready")throw new ArgumentException("Use --timeout with wait-ready.");
        if(command is "comments" or "diff" or "changes"&&value!=null){
            if(Has("--file"))throw new ArgumentException("Choose one file.");
            flags["--file"]=value;
        }
        folder=Path.GetFullPath(Arg("--repo")??(command=="open"?value:null)??".",root);
        git=GitSource.OpenDirectory(folder);
        if(Has("--changed")){
            if(command!="impact"||value!=null||Has("--line")||Has("--column"))
                throw new ArgumentException("Use impact --changed [--file PATH] without a symbol or position.");
            command="impact-changes";
        }
        bool batch=command is "changed-symbols" or "impact-changes";
        if(Has("--table")&&!AgentTable.Supports(command))
            throw new ArgumentException("Use --table with changed-symbols, impact, search, outline, usages, implementations, calls, callers, trace or diagnostics.");
        bool compare=batch&&Has("--base");
        bool local=Has("--local")||Has("--snapshot")||batch&&!compare;
        if(Has("--normalized")&&command!="impact-changes")throw new ArgumentException("Use --normalized with impact --changed.");
        if(local&&(!AgentQuery.Names.Contains(command)||Has("--base")||Has("--ref")&&Arg("--ref")!="HEAD"))
            throw new ArgumentException("Use --local only with graph commands on HEAD. Omit --base and --ref.");
        if(command=="changed-symbols"&&value!=null)throw new ArgumentException("Use --file PATH to filter changed symbols.");
        if(command=="trace"&&destination==null)throw new ArgumentException("Use trace FROM TO.");
        if(command!="trace"&&(Has("--to-file")||Has("--to-line")||Has("--to-column")))throw new ArgumentException("Destination options require trace.");
        if(Has("--to-column")&&!(Has("--to-file")&&Has("--to-line")))throw new ArgumentException("Provide --to-file and --to-line with --to-column.");
        if(Has("--base")&&!batch&&command is not ("changes" or "diff"))
            throw new ArgumentException("Use --base with changes, diff, impact --changed or changed-symbols.");
        if(Has("--budget")&&command!="context")throw new ArgumentException("Use --budget with context.");
        if(Arg("--file") is {} file)flags["--file"]=Relative(file);
        if(command is "diff" or "comments" or "reply")return await Local();
        if(command is "open" or "file" or "assembly" or "changes" or "pr" or "commit")return await Show();
        bool probe=command is "status" or "wait-ready";
        if(!probe&&!AgentQuery.Names.Contains(command))throw new ArgumentException("Unknown agent command. Run agent --help.");
        var query=new AgentQuery(command,value,command is "outline" or "snippet"?Relative(Required()):Arg("--file"),
            Number("--line"),Number("--column"),Number("--limit",1,100)??20,Number("--offset",0,1000000)??0,
            Arg("--scope")??"symbols",Number("--depth",1,command=="trace"?12:4)??(command=="trace"?6:command=="impact-changes"?3:1),
            local,destination,Arg("--to-file") is {} dest?Relative(dest):null,Number("--to-line"),Number("--to-column"),
            Number("--budget",256,16000)??4000,Has("--compact")||Has("--table"),Arg("--snapshot"),
            Has("--normalized")||Has("--table")&&command=="impact-changes");
        var reference=Arg("--ref")??"HEAD";
        string sha=git.Resolve(reference);
        bool standalone=compare||Has("--standalone")||Has("--unity")||Has("--plain")||Has("--unity-refs")||Has("--cache-dir");
        if(standalone&&(Has("--port")||probe||Has("--snapshot")))throw new ArgumentException("Choose a running port or a standalone index.");
        if(Has("--plain")&&(Has("--unity")||Has("--unity-refs")))throw new ArgumentException("Choose either plain C# or Unity.");
        if(probe)return await Status(reference,sha);
        var live=standalone?null:await Find();
        if(live!=null&&live.Info.GetProperty("sha").GetString()==sha)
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
        if(live!=null&&live.Info.GetProperty("target").GetString()==sha&&!live.Info.GetProperty("failed").GetBoolean())
            throw new Unavailable("indexing","Indexing in progress. Check agent status and retry.");
        if(Has("--port")||Has("--snapshot"))throw new Unavailable(State(live,sha),"No matching live index. Check agent status and --ref.");
        var options=new List<string>{"--repo",git.Root,"--ref",sha,"--offline"};
        if(Arg("--cache-dir") is {} cache)options.AddRange(["--cache-dir",cache]);
        if(Arg("--unity-refs") is {} refs)options.AddRange(["--unity-refs",refs]);
        else if(Has("--unity")||!Has("--plain")&&git.Blobs(sha,x=>x.EndsWith(".asmdef",StringComparison.OrdinalIgnoreCase)||
            x.EndsWith("ProjectSettings/ProjectVersion.txt",StringComparison.Ordinal)).Count>0)options.Add("--unity-auto");
        var settings=Options.Parse(options.ToArray());
        if(compare){
            var from=git.Resolve(Arg("--base")!);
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
        if(local)return await new AgentWorktree(git,settings).Query(query,index,"standalone",default);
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
        bool wait=command=="wait-ready";
        using var deadline=new CancellationTokenSource(TimeSpan.FromSeconds(Number("--timeout",1,3600)??300));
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
        int[] ports=Number("--port",1,65535) is int p?[p]:[Desktop.PreferredPort(git),5187];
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
                    if(Has("--port"))wrongProject=true;
                }
            }
            catch(Exception e) when(e is HttpRequestException or OperationCanceledException or JsonException or InvalidOperationException or FormatException){}
            return null;
        }
    }

    string View()
    {
        var view=Arg("--view")??(Has("--base")?"branch":"all");
        if(view is not ("staged" or "unstaged" or "branch" or "all"))throw new ArgumentException("Invalid --view.");
        if(view=="branch"&&!Has("--base"))throw new ArgumentException("Specify --base REF for branch changes.");
        return view;
    }
    async Task<object> Local()
    {
        var local=new LocalCheckout(git);
        var current=await local.Current(default);
        if(command=="reply"){
            if(flags.Keys.Any(key=>key is not ("--body" or "--repo")))throw new ArgumentException("Use reply ID --body TEXT [--repo DIR].");
            string id=Required();
            var reply=await LocalReview.AgentReply(git,current,id,Arg("--body")??"");
            return new {ok=true,current.Branch,current.Head,commentId=id,reply};
        }
        var limit=Number("--limit",1,100)??20;
        int offset=Number("--offset",0)??0;
        if(command=="comments")
        {
            var notes=LocalReview.LoadNotes(git,current.Branch).Where(n=>!n.Resolved&&(Arg("--file")==null||n.Path==Arg("--file"))).ToList();
            return new {ok=true,current.Branch,current.Head,total=notes.Count,items=notes.Skip(offset).Take(limit)};
        }
        var view=View();
        string basis=await local.Basis(current,view,Arg("--base"),default);
        var files=await local.Files(view,basis,default);
        if(Arg("--file") is {} path)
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
        if(Has("--ref"))throw new ArgumentException("UI commands use the saved Code snapshot. Use commit SHA to show a specific revision.");
        var args=new Dictionary<string,string>();
        if(command=="file")args["file"]=Relative(Required());
        if(command=="assembly")args["assemblies"]=value??"";
        if(command=="changes"){
            args["local"]=View();
            if(Arg("--base") is {} basis)args["base"]=basis;
        }
        if(command=="pr"){
            if(!int.TryParse(Required(),out int number)||number<=0)throw new ArgumentException("Supply a pull request number.");
            args["pr"]=number.ToString();
        }
        if(command=="commit")args["commit"]=git.Resolve(Required());
        if(command is "pr" or "commit" or "changes"&&Arg("--file") is {} path)args["diff"]=path;
        if(Number("--line") is int line){
            if(command=="file"){
                args["line"]=line.ToString();
                args["col"]=(Number("--column")??1).ToString();
                if(Number("--end-line",line) is int end)args["endLine"]=end.ToString();
                args["source"]="1";
            }else if(args.ContainsKey("diff")){args["diffLine"]=line.ToString();args["diffSide"]="RIGHT";}
            else throw new ArgumentException("Specify a file to select a line.");
        }
        var route=string.Join("&",args.Select(pair=>pair.Key+"="+Uri.EscapeDataString(pair.Value)));
        var server=Has("--link")||Has("--browser")?await Find():null;
        var url=server?.Url;
        var link=url==null?null:url+"/#"+route;
        if(Has("--link")){
            bool? verified=null;
            var indexedSha=server?.Info.GetProperty("sha").GetString();
            if(command=="file"&&indexedSha is {Length:40 or 64}&&indexedSha.All(char.IsAsciiHexDigit))
                verified=git.Run("--literal-pathspecs","ls-tree","-z",indexedSha,"--",args["file"]).StartsWith("100",StringComparison.Ordinal);
            return new {ok=true,project=git.Root,route="#"+route,url=link,verified,indexedSha};
        }
        if(Has("--browser")){
            if(link==null)throw new IOException("Start CodeAtlas for this repository first or use --port.");
            Process.Start(new ProcessStartInfo(link){UseShellExecute=true});
        }else{
            var pathToApp=Arg("--desktop-bin") is {} app?Path.GetFullPath(app,root):
                Path.GetFullPath(OperatingSystem.IsMacOS()?"../../MacOS/codeatlas-desktop":"../codeatlas-desktop.exe",AppContext.BaseDirectory);
            if(!File.Exists(pathToApp))throw new IOException("Desktop application not found. Supply --desktop-bin PATH or use --browser with a running server.");
            // A long-lived GUI must not keep the calling agent's stdout or stdin open.
            var start=new ProcessStartInfo(pathToApp){UseShellExecute=false,CreateNoWindow=true,
                RedirectStandardInput=true,RedirectStandardOutput=true,RedirectStandardError=true};
            start.ArgumentList.Add("--atlas-open");start.ArgumentList.Add(git.Root);start.ArgumentList.Add(route.Length==0?"project":route);
            Process.Start(start)?.Dispose();
        }
        return new {ok=true,requested=command,project=git.Root,route="#"+route};
    }
}
