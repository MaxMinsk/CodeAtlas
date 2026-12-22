// Parse invocation syntax without touching Git, a backend or a desktop
// process. Resolve relative files only once the checkout root is known.
sealed class AgentOptions
{
    static readonly string[] Switches=["--link","--browser","--standalone","--unity","--plain","--local","--compact","--changed","--normalized","--table","--history"];
    static readonly string[] Arguments=["--repo","--file","--line","--column","--end-line","--limit","--offset","--scope",
        "--depth","--ref","--cache-dir","--unity-refs","--view","--base","--port","--desktop-bin","--body",
        "--budget","--to-file","--to-line","--to-column","--snapshot","--timeout","--thread","--search"];

    readonly Dictionary<string,string> flags=new(StringComparer.Ordinal);
    readonly string root;
    readonly string? value,destination;
    readonly bool local;

    public string Folder { get; }
    public string Command { get; }
    public bool Compare { get; }
    public bool Standalone { get; }
    public bool IsProbe => Command is "status" or "wait-ready";
    public bool IsNavigation => Command is "open" or "file" or "assembly" or "changes" or "pr" or "commit";
    public bool IsCheckout => Command is "diff" or "comments" or "reply" or "questions";
    public string? QuestionSelector=>value;

    public string? ThreadId => Arg("--thread");
    public string? DiscussionSearch => Arg("--search")?.Trim();
    public bool History => Has("--history")||ThreadId!=null||DiscussionSearch!=null;
    public bool Table => Has("--table");
    public string Reference => Arg("--ref")??"HEAD";
    public string? Base => Arg("--base");
    public string? CacheDirectory => Arg("--cache-dir");
    public string? UnityReferences => Arg("--unity-refs");
    public bool Unity => Has("--unity");
    public bool Plain => Has("--plain");
    public bool Link => Has("--link");
    public bool Browser => Has("--browser");
    public string? DesktopBin => Arg("--desktop-bin") is {} app?Path.GetFullPath(app,root):null;
    public int? Port => Number("--port",1,65535);
    public int TimeoutSeconds => Number("--timeout",1,3600)??300;
    public string Body => Arg("--body")??"";
    public int Limit => History ? Number("--limit",1,5)??3 : Number("--limit",1,100)??20;
    public int Offset => Number("--offset",0,IsCheckout?int.MaxValue:1000000)??0;

    public static AgentOptions Parse(string[] args,string startDirectory) => new(args,startDirectory);

    AgentOptions(string[] args,string startDirectory)
    {
        if(args.Length==0)throw new ArgumentException("Missing command.");
        root=startDirectory;
        string command=args[0];
        (value,destination)=ReadArguments(args);
        if(command=="open"&&value!=null&&Has("--repo"))throw new ArgumentException("Choose one project path.");
        if(command is "status" or "index" or "wait-ready"&&value!=null)throw new ArgumentException("Use --repo DIR for a project.");
        if(Has("--timeout")&&command!="wait-ready")throw new ArgumentException("Use --timeout with wait-ready.");
        if(command is "comments" or "diff" or "changes"&&value!=null){
            if(Has("--file"))throw new ArgumentException("Choose one file.");
            flags["--file"]=value;
        }
        Folder=Path.GetFullPath(Arg("--repo")??(command=="open"?value:null)??".",root);
        if(Has("--changed")){
            if(command!="impact"||value!=null||Has("--line")||Has("--column"))
                throw new ArgumentException("Use impact --changed [--file PATH] without a symbol or position.");
            command="impact-changes";
        }
        Command=command;
        bool batch=Command is "changed-symbols" or "impact-changes" or "check";
        Compare=batch&&Has("--base");
        local=Has("--local")||Has("--snapshot")||batch&&!Compare;
        Standalone=Compare||Has("--standalone")||Unity||Plain||UnityReferences!=null||CacheDirectory!=null;
        Validate(batch);
    }

    (string? Value,string? Destination) ReadArguments(string[] args)
    {
        string? first=null,second=null;
        for(int i=1;i<args.Length;i++)
        {
            var arg=args[i];
            if(!arg.StartsWith("--")&&first==null){first=arg;continue;}
            if(args[0]=="trace"&&!arg.StartsWith("--")&&second==null){second=arg;continue;}
            if(Has(arg))throw new ArgumentException("Duplicate option "+arg);
            if(Switches.Contains(arg))flags.Add(arg,"true");
            else if(Arguments.Contains(arg)&&i+1<args.Length&&!args[i+1].StartsWith("--"))flags.Add(arg,args[++i]);
            else throw new ArgumentException("Unknown argument or missing value: "+arg);
        }
        return (first,second);
    }

    void Validate(bool batch)
    {
        var command=Command;
        if(DiscussionSearch!=null&&(command!="comments"||ThreadId!=null||DiscussionSearch.Length is <2 or >100))
            throw new ArgumentException("Use comments [FILE] --search TEXT with 2 to 100 characters.");
        if(History&&DiscussionSearch==null&&(command!="comments"||string.IsNullOrWhiteSpace(Arg("--file"))))
            throw new ArgumentException("Choose one file: comments FILE --history or comments FILE --thread ID.");
        if(ThreadId is {} id&&(id.Length!=12||!id.All(Uri.IsHexDigit)||Has("--limit")||Has("--offset")))
            throw new ArgumentException("Use comments FILE --thread ID with a 12-character thread ID and no paging.");
        if(Table&&!AgentTable.Supports(command))
            throw new ArgumentException("Use --table with check, changed-symbols, impact, search, outline, usages, implementations, calls, callers, trace or diagnostics.");
        if(Has("--normalized")&&command is not ("impact-changes" or "check"))throw new ArgumentException("Use --normalized with check or impact --changed.");
        if(command=="check"&&(value!=null||Has("--line")||Has("--column")||Has("--end-line")))
            throw new ArgumentException("Use check [--file PATH] without a symbol or position.");
        if(local&&(!AgentQuery.Names.Contains(command)||Has("--base")||Has("--ref")&&Arg("--ref")!="HEAD"))
            throw new ArgumentException("Use --local only with graph commands on HEAD. Omit --base and --ref.");
        if(command=="changed-symbols"&&value!=null)throw new ArgumentException("Use --file PATH to filter changed symbols.");
        if(command=="trace"&&destination==null)throw new ArgumentException("Use trace FROM TO.");
        if(command!="trace"&&(Has("--to-file")||Has("--to-line")||Has("--to-column")))throw new ArgumentException("Destination options require trace.");
        if(Has("--to-column")&&!(Has("--to-file")&&Has("--to-line")))throw new ArgumentException("Provide --to-file and --to-line with --to-column.");
        if(Has("--base")&&!batch&&command is not ("changes" or "diff"))
            throw new ArgumentException("Use --base with changes, diff, check, impact --changed or changed-symbols.");
        if(Has("--budget")&&command!="context")throw new ArgumentException("Use --budget with context.");
        if(command=="questions"&&flags.Keys.Any(k=>k is not ("--repo" or "--limit" or "--offset")))
            throw new ArgumentException("Use questions [PR or question ID] [--repo DIR] [--limit N --offset N].");
        if(IsNavigation||IsCheckout)return;
        if(!IsProbe&&!AgentQuery.Names.Contains(command))throw new ArgumentException("Unknown agent command. Run agent --help.");
        if(Standalone&&(Has("--port")||IsProbe||Has("--snapshot")))throw new ArgumentException("Choose a running port or a standalone index.");
        if(Plain&&(Unity||UnityReferences!=null))throw new ArgumentException("Choose either plain C# or Unity.");
    }

    bool Has(string flag)=>flags.ContainsKey(flag);
    string? Arg(string flag)=>flags.GetValueOrDefault(flag);
    int? Number(string flag,int min=1,int max=int.MaxValue)
    {
        if(!Has(flag))return null;
        if(int.TryParse(Arg(flag),out var n)&&n>=min&&n<=max)return n;
        throw new ArgumentException($"Invalid {flag}, expected {min}..{max}.");
    }
    string Relative(string repository,string path)
    {
        var name=Path.GetRelativePath(repository,Path.GetFullPath(path,Folder)).Replace(Path.DirectorySeparatorChar,'/');
        if(!GitSource.ValidFilePath(name)||name.Split('/').Any(p=>p.Equals(".git",StringComparison.OrdinalIgnoreCase)))
            throw new ArgumentException("Choose a file inside this worktree.");
        return name;
    }
    string Required()=>!string.IsNullOrWhiteSpace(value)?value:throw new ArgumentException($"Missing argument for {Command}.");

    public string? FileIn(string repository) => Arg("--file") is {} file?Relative(repository,file):null;

    public AgentQuery CreateQuery(string repository)
    {
        var file=FileIn(repository);
        if(Command is "outline" or "snippet")file=Relative(repository,Required());
        bool trace=Command=="trace",impact=Command is "impact-changes" or "check";
        int depth=Number("--depth",1,trace?12:4)??(trace?6:impact?3:1);
        return new AgentQuery(Command,value,file,Number("--line"),Number("--column"),Limit,Offset,
            Arg("--scope")??"symbols",depth,local,destination,
            Arg("--to-file") is {} dest?Relative(repository,dest):null,Number("--to-line"),Number("--to-column"),
            Number("--budget",256,16000)??4000,Compact:Has("--compact")||Table,Snapshot:Arg("--snapshot"),
            Normalized:Has("--normalized")||Table&&impact);
    }

    public string ReplyId()
    {
        if(flags.Keys.Any(key=>key is not ("--body" or "--repo")))throw new ArgumentException("Use reply ID --body TEXT [--repo DIR].");
        return Required();
    }

    public string View()
    {
        var view=Arg("--view")??(Has("--base")?"branch":"all");
        if(view is not ("staged" or "unstaged" or "branch" or "all"))throw new ArgumentException("Invalid --view.");
        if(view=="branch"&&!Has("--base"))throw new ArgumentException("Specify --base REF for branch changes.");
        return view;
    }

    public Dictionary<string,string> CreateRoute(string repository,Func<string,string> resolve)
    {
        var file=FileIn(repository);
        if(Has("--ref"))throw new ArgumentException("UI commands use the saved Code snapshot. Use commit SHA to show a specific revision.");
        var args=new Dictionary<string,string>();
        if(Command=="file")args["file"]=Relative(repository,Required());
        if(Command=="assembly")args["assemblies"]=value??"";
        if(Command=="changes"){
            args["local"]=View();
            if(Arg("--base") is {} basis)args["base"]=basis;
        }
        if(Command=="pr"){
            if(!int.TryParse(Required(),out int number)||number<=0)throw new ArgumentException("Supply a pull request number.");
            args["pr"]=number.ToString();
        }
        if(Command=="commit")args["commit"]=resolve(Required());
        if(Command is "pr" or "commit" or "changes"&&file is {} path)args["diff"]=path;
        if(Number("--line") is int line){
            if(Command=="file"){
                args["line"]=line.ToString();
                args["col"]=(Number("--column")??1).ToString();
                if(Number("--end-line",line) is int end)args["endLine"]=end.ToString();
                args["source"]="1";
            }else if(args.ContainsKey("diff")){args["diffLine"]=line.ToString();args["diffSide"]="RIGHT";}
            else throw new ArgumentException("Specify a file to select a line.");
        }
        return args;
    }
}
