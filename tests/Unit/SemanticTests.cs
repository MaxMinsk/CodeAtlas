using Microsoft.CodeAnalysis.CSharp;

static class SemanticTests
{
    public static void Run()
    {
        static SemanticComparison Diff(string old, string current, params SemanticBlock[] blocks) =>
            SemanticComparer.Compare("Example.cs",old.Split('\n'),current.Split('\n'),new CSharpParseOptions(),default,blocks);
        static void Check(bool condition,string message)
        {
            if (!condition) throw new Exception(message);
        }
        const string members="""
        namespace N;
        class A {
            int f;
            public A() {}
            public int Value => f;
            void M(int x) { f = x; }
            void M(string x) { f = x.Length; }
        }
        """;
        var moved=Diff(members,members.Replace("    void M(int x) { f = x; }\n","").Replace("    int f;","    void M(int x) { f = x + 1; }\n    int f;"));
        Check(moved.Parsed && moved.Kind=="modified","failed to parse");
        Check(moved.Types!.Single()==new TypeScope("A",2,8),"type scope");
        Check(moved.Members.Single(m=>m.Moved)==new SemanticMember("A.M(int)","modified",6,6,3,3,true,true),"moved and edited overloaded method");
        Check(!Diff("class A { void M(){} }","class A {}").Members.Single().StandaloneMethod,"shared line cannot fold");
        Check(moved.Members.Single(m=>m.Name=="A.M(string)").Kind=="unchanged","matched wrong overload");
        Check(moved.Members.Any(m=>m.Name=="A.A()") && moved.Members.Any(m=>m.Name=="A.Value"),"constructor/property");
        const string ab="class C {\nvoid A() {}\nvoid B() {}\n}";
        const string ba="class C {\nvoid B() {}\nvoid A() {}\n}";
        Check(Diff(ab,ba,new(2,1,2,0),new(4,0,3,1)).Members.Single(m=>m.Moved).Name=="C.A()","Git relocated A");
        Check(Diff(ab,ba,new(2,0,2,1),new(3,1,4,0)).Members.Single(m=>m.Moved).Name=="C.B()","Git relocated B");
        var inserted=Diff(members,members.Replace("int f;","int f;\n    int g;"));
        Check(inserted.Members.All(m=>!m.Moved) && inserted.Members.Single(m=>m.Kind=="added").NewStart==4,"insertion labelled as move");
        var deleted=Diff(members,members.Replace("    public A() {}\n",""));
        Check(deleted.Members.Single(m=>m.Kind=="removed").OldStart==4 && deleted.Members.All(m=>!m.Moved),"removal");

        var mixed=Diff(members,members.Replace("int f;","int  f;").Replace("=> f;","=> f; // comment").Replace("= x;","= 1;"),
            new(3,1,3,1), new(5,1,5,1), new(6,1,6,1));
        Check(mixed.Kind=="modified" && mixed.BlockKinds!.SequenceEqual(["format","comments","modified"]),"mixed blocks");
        Check(mixed.Members.Single(m=>m.Name=="A.Value").Kind=="comments","trailing comment");
        Check(Diff(members,members.Replace("int f;","int\n        f;")).Kind=="format","newlines");
        Check(Diff(members,members.Replace("int f;","int f;\n    // field"),new SemanticBlock(4,0,4,1)).BlockKinds![0]=="comments","comment insertion");
        Check(Diff(members,members.Replace("int f;","int f;\n    "),new SemanticBlock(4,0,4,1)).BlockKinds![0]=="format","whitespace insertion");
        var docs=Diff(members,members.Replace("public A()","/// <summary>Construct</summary>\n    public A()"));
        Check(docs.Members.Single(m=>m.Name=="A.A()") is { Kind:"comments", NewStart:4, NewEnd:5 },"doc comment");
        var inactive="#if EDITOR\nclass Hidden {}\n#endif\n"+members;
        Check(Diff(inactive,inactive.Replace("Hidden","Changed"),new SemanticBlock(2,1,2,1)) is {Kind:"modified",BlockKinds:["modified"]},"disabled code");
        Check(Diff(inactive,inactive.Replace("EDITOR","OTHER")).Kind=="modified","changed directive");
        var multiline="class A {\n    string s = @\"start\n    // text\n    end\";\n}";
        Check(Diff(multiline,multiline.Replace("// text","// changed"),new SemanticBlock(3,1,3,1)) is {Kind:"modified",BlockKinds:["modified"]},"literal text hidden");
        const string comment="class A {\n/* start\ntext\nend */\nint x;\n}";
        Check(Diff(comment,comment.Replace("text","edit"),new SemanticBlock(3,1,3,1)) is {Kind:"comments",BlockKinds:["comments"]},"multiline comment body");
        Check(Diff("class A {\nint x;\n}", "class A {\n/*\nint x;\n*/\n}", new(2,0,2,1), new(3,0,4,1))
            is {Kind:"modified",BlockKinds:["modified","modified"]},"commenting out code is not comment-only");
        Check(!Diff(members,members.Replace("int f;", "int\u2028f;")).Parsed,"Git/Roslyn line mismatch");
        Check(!Diff(members,members+"{").Parsed,"syntax fallback");
        Check(SemanticComparer.Compare("A.cs",[],members.Split('\n'),new CSharpParseOptions(),default).Kind=="added","added file");
        Check(SemanticComparer.Compare("A.cs",members.Split('\n'),[],new CSharpParseOptions(),default).Kind=="removed","removed file");
        try {
            SemanticComparer.Compare("A.cs",[],[],new CSharpParseOptions(),new CancellationToken(true));
            throw new Exception("Cancellation was ignored");
        }catch(OperationCanceledException){}
        Console.WriteLine("PASS semantic comparison, moved declarations, overloads, styles, comments, directives, strings and fallback");
    }
}
