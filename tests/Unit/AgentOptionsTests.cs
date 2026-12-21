// No real checkout, network or running desktop required.
static class AgentOptionsTests
{
    public static void Run()
    {
        string root=Path.Combine(Path.GetTempPath(),"Agent options");
        string nested=Path.Combine(root,"Core");
        AgentOptions Parse(params string[] args)=>AgentOptions.Parse(args,nested);
        AgentQuery Query(params string[] args)=>Parse(args).CreateQuery(root);

        Equal(new AgentQuery("check",File:"Core/Actor.cs",Depth:3,Local:true,Compact:true,Normalized:true),
            Query("check","--file","Actor.cs","--table"));
        Equal(new AgentQuery("check",Depth:2),Query("check","--base","develop","--ref","feature","--depth","2"));
        Reject(()=>Query("check","Actor"),"without a symbol");
        Reject(()=>Query("check","--line","5"),"without a symbol");
        Reject(()=>Query("check","--base","HEAD","--snapshot","old"),"Use --local");
        Equal(new AgentQuery("impact-changes",File:"Core/Actor.cs",Depth:3,Local:true,Compact:true,Normalized:true),
            Query("impact","--changed","--file","Actor.cs","--table"));
        Equal(new AgentQuery("changed-symbols",Local:true,Compact:true,Snapshot:"pinned"),
            Query("changed-symbols","--snapshot","pinned","--table"));
        var compare=Parse("impact","--changed","--base","develop","--ref","feature","--normalized");
        Equal(true,compare.Compare && compare.Standalone);
        Equal("feature",compare.Reference);
        Equal("develop",compare.Base);
        Equal(new AgentQuery("impact-changes",Depth:3,Normalized:true),compare.CreateQuery(root));
        Equal(new AgentQuery("trace","Actor.Start","Core/Actor.cs",1,4,Depth:12,
            Destination:"Target.Stop",ToFile:"Target.cs",ToLine:10,ToColumn:2,Compact:true),
            Query("trace","--file","Actor.cs","Actor.Start","--line","1","--column","4",
                "Target.Stop","--to-file","../Target.cs","--to-line","10","--to-column","2","--depth","12","--table"));
        Equal(6,Query("trace","One","Two").Depth);
        Equal(new AgentQuery("outline","Actor.cs","Actor.cs",Limit:100,Offset:1000000),
            Query("outline","Actor.cs","--repo","..","--limit","100","--offset","1000000"));
        Equal(new AgentQuery("context","Start",Budget:256),Query("context","Start","--budget","256"));
        Equal("Core/Actor.cs",Parse("diff","Actor.cs").FileIn(root));
        Equal("branch",Parse("diff","--base","origin/develop").View());
        Equal("all",Parse("changes").View());
        Equal("123",Parse("reply","123","--body","A note").ReplyId());
        Equal(65535,Parse("status","--port","65535").Port);
        Equal(300,Parse("wait-ready").TimeoutSeconds);
        Equal(3600,Parse("wait-ready","--timeout","3600").TimeoutSeconds);

        // Opening a saved file must not resolve a commit. Commit navigation
        // resolves only its explicit revision, preserving path coordinates.
        var file=Parse("file","Save #1.cs","--line","4","--end-line","5").CreateRoute(root,_=>throw new Exception());
        Equal("Core/Save #1.cs",file["file"]);
        Equal("1",file["col"]);
        Equal("5",file["endLine"]);
        var commit=Parse("commit","HEAD^","--file","Actor.cs","--line","4")
            .CreateRoute(root,revision=>revision=="HEAD^"?"abc":throw new Exception());
        Equal("abc",commit["commit"]);
        Equal("Core/Actor.cs",commit["diff"]);
        Equal("4",commit["diffLine"]);
        Equal("RIGHT",commit["diffSide"]);

        Reject(()=>Parse("open","Core","--repo","."),"Choose one project");
        Reject(()=>Parse("impact","--file","--changed"),"missing value");
        Reject(()=>Parse("trace","Only"),"trace FROM TO");
        Reject(()=>Query("trace","One","Two","--depth","13"),"Invalid --depth");
        Reject(()=>Query("calls","One","--depth","5"),"Invalid --depth");
        Reject(()=>Query("search","One","--offset","1000001"),"Invalid --offset");
        Reject(()=>Query("outline","../../Other.cs"),"inside this worktree");
        Reject(()=>Query("trace","One","Two","--to-file","../.Git/info"),"inside this worktree");
        Reject(()=>Query("impact","--changed","--snapshot","pinned","--standalone"),"standalone index");
        Reject(()=>Query("changed-symbols","--base","HEAD","--port","5187"),"standalone index");
        Reject(()=>Query("index","--plain","--unity"),"plain C# or Unity");
        Reject(()=>Parse("diff","--view","branch").View(),"Specify --base");
        Reject(()=>Parse("reply","123","--port","5187").ReplyId(),"Use reply ID");
        Reject(()=>Parse("pr","-2").CreateRoute(root,_=>throw new Exception()),"pull request number");
        Console.WriteLine("PASS agent option parsing, command constraints, graph requests and UI routes");
    }

    private static void Equal<T>(T expected,T actual)
    {
        if(!EqualityComparer<T>.Default.Equals(expected,actual))
            throw new InvalidOperationException($"Expected {expected}, got {actual}.");
    }

    private static void Reject(Action action,string message)
    {
        try { action(); }
        catch(ArgumentException error) when(error.Message.Contains(message,StringComparison.Ordinal)) { return; }
        throw new InvalidOperationException("Expected an argument error containing "+message);
    }
}
