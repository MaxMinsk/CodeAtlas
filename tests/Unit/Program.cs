using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;

static void Check(bool success, string message)
{
    if (!success) throw new InvalidOperationException(message);
}

static void Throws<T>(Action action) where T : Exception
{
    try { action(); }
    catch (T) { return; }
    throw new InvalidOperationException($"Expected {typeof(T).Name}");
}

static void CheckHints()
{
    var compilation = CSharpCompilation.Create("Hints",
        [CSharpSyntaxTree.ParseText("class C { public T Echo<T>(T value) => value; }")],
        [MetadataReference.CreateFromFile(typeof(object).Assembly.Location)]);
    var method = (IMethodSymbol)compilation.GetTypeByMetadataName("C")!.GetMembers("Echo").Single();
    var text = compilation.GetSpecialType(SpecialType.System_String);
    var nullable = text.WithNullableAnnotation(NullableAnnotation.Annotated);
    var echo = method.Construct(nullable);
    var hints = new TypeHints();
    Check(hints.Add(null, null, false) == 0, "Unbound symbol received a hint");
    Check(hints.Add(compilation.CreateErrorTypeSymbol(null, "Missing", 0), null, true) == 0, "Error type leaked");
    Check(hints.Add(echo, null, false) == 1 && hints.Add(echo, null, false) == 1, "Repeated hint was not shared");
    Check(hints.Add(text, null, true) == 2 && hints.Add(nullable, null, true) == 3, "Lost nullability");
    var file = hints.FinishFile();
    Check(file[0].Type == "string?" && file[0].Signature!.Contains("Echo<string?>"), "Generic return type lost");
    Check(file[1].Type == "string" && file[2].Type == "string?", "Incorrect local type");
    Check(hints.Add(text, null, true) == 1 && hints.FinishFile().Length == 1, "Hint IDs crossed files");
}

static void CheckComparison()
{
    const string original = "class C { int F() => 1; }";
    static SemanticComparison Compare(string line, CancellationToken token = default) =>
        SemanticComparer.Compare("C.cs", [original], [line], new CSharpParseOptions(), token, [new(1, 1, 1, 1)]);
    foreach (var (line, kind) in new[] {
        (original, "unchanged"), (original + " // note", "comments"),
        (original.Replace("=> 1", "=>1"), "format"), (original.Replace("1", "2"), "modified") })
    {
        var result = Compare(line);
        Check(result.Parsed && result.Kind == kind && result.BlockKinds!.Single() == kind, $"Expected {kind}");
    }
    Check(Compare("class C {") is { Parsed: false, Kind: "modified", BlockKinds: ["modified"] }, "Invalid C# hidden");
    Throws<OperationCanceledException>(() => Compare(original, new CancellationToken(true)));
}

static void CheckHintCodec()
{
    // Lock the wire format across two files and across a file without hints.
    using var stream = new MemoryStream();
    using var output = new BinaryWriter(stream);
    var writer = new SnapshotHints.Writer(output);
    writer.WriteFile([new("int", null)]);
    writer.WriteFile([]);
    writer.WriteFile([new("int", "F()")]);
    byte[] expected = [1, 1, 3, 105, 110, 116, 0, 0, 1, 2, 1, 3, 70, 40, 41];
    Check(stream.ToArray().SequenceEqual(expected), "Changed snapshot hint format");
    stream.Position = 0;
    using var input = new BinaryReader(stream);
    var reader = new SnapshotHints.Reader(input);
    Check(reader.ReadFile() is [{ Type: "int", Signature: null }] && reader.ReadFile() is []
        && reader.ReadFile() is [{ Type: "int", Signature: "F()" }], "Lost cross-file string reference");
    foreach (byte[] invalid in new byte[][] { [1, 0], [1, 2], [1, 1, 0, 3], [255, 255, 255, 255, 15] })
    {
        using var source = new BinaryReader(new MemoryStream(invalid));
        Throws<InvalidDataException>(() => new SnapshotHints.Reader(source).ReadFile());
    }
}

static void CheckSnapshots()
{
    var root = Directory.CreateTempSubdirectory("atlas-codec-");
    try
    {
        var git = new GitSource(root.FullName);
        git.Run("init", "-q", "-b", "main");
        CodeIndex Index(int workers) => CodeIndex.Build(git, git.Resolve("HEAD"),
            Options.Parse(["--index-workers", workers.ToString()]), null, _ => {}, new ErrorSummary(), null, null, null);
        CodeIndex CommitAndIndex(string message)
        {
            git.Run("add", ".");
            git.Run("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--no-gpg-sign", "-qm", message);
            return Index(1);
        }
        static byte[] Encode(CodeIndex index, CodeIndex? parent = null)
        {
            using var stream = new MemoryStream();
            index.WriteSnapshot(stream, "test", parent);
            return stream.ToArray();
        }
        CodeIndex Decode(byte[] bytes, string sha, CodeIndex? parent = null, string key = "test")
        {
            using var stream = new MemoryStream(bytes);
            return CodeIndex.ReadSnapshot(stream, key, sha, git, parent);
        }
        File.WriteAllText(Path.Combine(root.FullName, "B.cs"), "public class B { public static int Value() => 7; }");
        File.WriteAllText(Path.Combine(root.FullName, "C.cs"), "class C { int Run() => B.Value(); }");
        var basis = CommitAndIndex("base");
        var snapshot = Encode(basis);
        Throws<InvalidDataException>(() => Decode(snapshot, basis.Sha, key: "other"));
        var parent = Decode(snapshot, basis.Sha);
        parent.Profile = "test";
        parent.CacheIdentity = "cache-1";
        static SymbolEntry Value(CodeIndex index) => index.Symbols.Single(s => s.Name == "Value");
        var oldId = Value(parent).Id;
        Check(Value(parent).Usages.Single().File == "C.cs", "Missing cross-file usage");
        Check(parent.Files["C.cs"].Tokens[0].SequenceEqual(basis.Files["C.cs"].Tokens[0]), "Token mismatch");

        // Insert before both files so borrowed call sites must change IDs.
        File.WriteAllText(Path.Combine(root.FullName, "A.cs"), "class A {}");
        var head = CommitAndIndex("insert");
        Check(Value(head).Id != oldId, "Fixture did not renumber symbols");
        var delta = Encode(head, parent);
        parent.CacheIdentity = "cache-2";
        Throws<InvalidDataException>(() => Decode(delta, head.Sha, parent));
        parent.CacheIdentity = "cache-1";
        var restored = Decode(delta, head.Sha, parent);
        Check(restored.Symbols.Count == head.Symbols.Count, "Missing symbols");
        foreach (var expected in head.Symbols)
        {
            var actual = restored.Symbols[expected.Id];
            Check(actual.Declaration == expected.Declaration && actual.Usages.SequenceEqual(expected.Usages)
                && actual.Calls.SequenceEqual(expected.Calls), $"Incorrect edges for {expected.Name}");
        }
        var file = restored.Files["C.cs"];
        Check(file.Tokens[0].SequenceEqual(head.Files["C.cs"].Tokens[0]) && file.Hints.SequenceEqual(head.Files["C.cs"].Hints),
            "Borrowed tokens or hints did not match the full index");
        Check(Value(parent).Id == oldId && parent.Files["C.cs"].Tokens[0].SequenceEqual(basis.Files["C.cs"].Tokens[0]),
            "Reading delta mutated the base snapshot");

        // Span multiple windows, sharing declarations and pointing many callers
        // at the same method. Include diagnostics so example order matters too.
        File.WriteAllText(Path.Combine(root.FullName, "I.cs"), "interface I { int Read(); }");
        for (int i = 0; i < 110; i++)
        {
            var source = $$"""
                partial class Registry { public int Get{{i}}() => new Part{{i}}().Read(); }
                class Part{{i}} : I { public int Read() { var value = B.Value(); return value + {{i}}; } }
                """;
            if (i % 13 == 0) source += $"\nclass Broken{i} : Missing{i} {{}}";
            File.WriteAllText(Path.Combine(root.FullName, $"Part{i}.cs"), source);
        }
        var serial = CommitAndIndex("concurrent readers");
        Check(serial.Errors > 0 && Value(serial).Usages.Count == 111, "Parallel fixture is incomplete");
        Check(serial.Symbols.Single(s => s.Name == "Registry").Kind == "Class", "Partial type duplicated");
        var digest = IndexProbe.Digest(serial);
        foreach (int workers in new[] { 2, 4, 8 })
            Check(IndexProbe.Digest(Index(workers)) == digest, $"Index changed with {workers} workers");
        Console.WriteLine("PASS identical semantic results with 1, 2, 4 and 8 workers");
        CheckSiblingAssemblies(git,root.FullName);
    }
    finally
    {
        // Windows Git marks loose objects as read-only.
        if (OperatingSystem.IsWindows())
            foreach (var file in root.EnumerateFiles("*", SearchOption.AllDirectories))
                if (file.IsReadOnly) file.IsReadOnly = false;
        root.Delete(recursive: true);
    }
}

if (args is ["worktree-parity", var checkout, var reference])
{
    await WorktreeProbe.Run(checkout,reference);
    return;
}
if (args is ["review-profile", var files, var rounds, ..var mode] && mode is [] or ["single"] or ["body"] or ["preview"] or ["batch"])
{
    ReviewProbe.Run(int.Parse(files), int.Parse(rounds), mode.Length == 1, mode is ["body"] or ["preview"] or ["batch"],
        mode is ["preview"] or ["batch"], batch: mode is ["batch"]);
    return;
}
if (args is ["profile", ..var profile])
{
    IndexProbe.Run(profile);
    return;
}
static void CheckSiblingAssemblies(GitSource git,string root)
{
    void Assembly(string name,string[] references,string source)
    {
        string folder=Directory.CreateDirectory(Path.Combine(root,"Assets",name)).FullName;
        File.WriteAllText(Path.Combine(folder,name+".asmdef"),
            System.Text.Json.JsonSerializer.Serialize(new {name,references}));
        File.WriteAllText(Path.Combine(folder,name+".cs"),source);
    }
    // Declaration order places consumers before their dependencies.
    Assembly("Shared",[],"public static class Core { public static int Read() => 1; }");
    for (int i=0;i<9;i++)
        Assembly("Client"+i,["Shared"],$"public class Client{i} {{ public int Read() => Core.Read(); Missing{i} field; }}");
    Assembly("App",["Client0"],"class App { int Go() => new Client0().Read(); }");
    git.Run("add","Assets");
    git.Run("-c","user.name=Test","-c","user.email=test@example.invalid","commit","--no-gpg-sign","-qm","asmdef levels");
    var sha=git.Resolve("HEAD");
    CodeIndex Build(int workers)
    {
        var options=Options.Parse(["--repo",root,"--unity","--offline","--no-cache","--include","Assets","--index-workers",workers.ToString()]);
        var graph=new UnityGraph(git,sha,options);
        var index=CodeIndex.Build(git,sha,options,graph,_=>{},new ErrorSummary(),null,null,null);
        var depths=graph.CompilationDepths();
        Check(depths["Shared"]==0 && depths["Client0"]==1 && depths["App"]==2,"Incorrect assembly depth");
        return index;
    }
    var serial=Build(1);
    Check(serial.Errors==9 && serial.Symbols.Any(s=>s.Name=="Read" && s.Usages.Count==9),
        "Missing sibling errors or incoming cross-assembly edges");
    var expected=IndexProbe.Digest(serial);
    foreach (int workers in new[]{2,4,8})
        Check(IndexProbe.Digest(Build(workers))==expected,"Parallel assemblies changed the snapshot");
    Console.WriteLine("PASS ordered diagnostics and shared call targets across independent Unity assemblies");
}

static void CheckFileDiagnostics()
{
    string[] files =
    [
        "#error First\nusing Missing; partial class Shared : Unknown { void A() { MissingCall(); } }",
        "partial class Shared : Second { InvalidType field; int B() => DoesNotExist; }",
        "class Broken { int P { get; set; } int Test() { int x = ; return y; } }",
        "class Twice {} class Twice {}",
        "class MissingBase : Absent { [Bad] void Run() { return 4; } }",
        "#warning Just a warning\nclass Valid { }",
        "class Syntax { int M() { return 42 } }"
    ];
    var trees = files.Select((source,i) => CSharpSyntaxTree.ParseText(source,path:$"File{i}.cs")).ToArray();
    var compilation = CSharpCompilation.Create("Mixed",trees,
        [MetadataReference.CreateFromFile(typeof(object).Assembly.Location)],
        new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary,concurrentBuild:false));
    var shared = FileDiagnostics.InFileOrder(compilation).ToLookup(d => d.Location.SourceTree);
    static IEnumerable<string> Errors(IEnumerable<Diagnostic> input) =>
        input.Where(d => d.Severity == DiagnosticSeverity.Error)
            .Select(d => $"{d.Id} {d.Location.SourceSpan} {d.GetMessage()}");
    int count = 0;
    foreach (var tree in trees)
    {
        var model = compilation.GetSemanticModel(tree);
        var expected = Errors(model.GetDiagnostics()).ToArray();
        var actual = Errors(shared[tree]).ToArray();
        Check(actual.SequenceEqual(expected), $"Diagnostics changed in {tree.FilePath}: {string.Join(" / ",actual)} vs {string.Join(" / ",expected)}");
        count += actual.Length;
    }
    Check(count >= 10, "Expected syntax, declaration and method body errors");
    Console.WriteLine($"PASS {count} identical errors in source and compiler order");
}
static async Task CheckPublicDownload()
{
    string[] names = ["GH_TOKEN","GITHUB_TOKEN"];
    var saved = names.Select(Environment.GetEnvironmentVariable).ToArray();
    try
    {
        foreach (var name in names) Environment.SetEnvironmentVariable(name,null);
        using var request = new HttpRequestMessage(HttpMethod.Get,"https://api.github.com/repos/Example/App/releases/assets/1");
        await new GithubReviews("Example/App").AuthorizeRequest(request,CancellationToken.None);
        Check(request.Headers.Authorization == null,"Anonymous asset requests must omit Authorization");
        Environment.SetEnvironmentVariable(names[0],"local-test-only");
        await new GithubReviews("Example/App").AuthorizeRequest(request,CancellationToken.None);
        Check(request.Headers.Authorization?.Scheme == "Bearer","Authenticated update lost its header");
        Console.WriteLine("PASS anonymous and authenticated release request headers");
    }
    finally
    {
        for (int i=0;i<names.Length;i++) Environment.SetEnvironmentVariable(names[i],saved[i]);
    }
}

static void CheckReleaseAssets()
{
    const string windows = "CodeAtlas-windows-x64.exe";
    const string mac = "CodeAtlas-macos-arm64.app.tar.gz";
    const string version = "1.2.3";
    const string digest = "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    var dir = Path.GetTempPath();
    object Entry(string name, long size = 3, string state = "uploaded", string? hash = digest) =>
        new { name, id = 42, size, state, digest = hash };
    DesktopRelease Parse(object[] assets, string platform = "windows-x64", string tag = "v1.2.3",
        bool draft = false, bool prerelease = false) =>
        new(System.Text.Json.JsonSerializer.SerializeToElement(new { tag_name = tag, draft, prerelease, assets }),
            DesktopRelease.PackageFor(platform));

    object[] both = [Entry(windows), Entry(mac), Entry(mac + ".sig"), Entry(windows + ".sig")];
    var release = Parse(both);
    var plan = release.Plan(version, dir);
    Check(plan.Length == 2 && plan[0].Name == windows + ".sig" && plan[1].Name == windows &&
        plan[1].Target == Path.Combine(dir, "package"), "Incorrect Windows update assets");
    Check(Parse(both, "macos-arm64").Plan(version, dir)[1].Name == mac, "Incorrect Apple Silicon package");
    plan[1].Verify(new MemoryStream("abc"u8.ToArray()));
    Throws<InvalidDataException>(() => plan[1].Verify(new MemoryStream("abd"u8.ToArray())));
    Throws<InvalidDataException>(() => plan[1].Verify(new MemoryStream("ab"u8.ToArray())));
    Throws<InvalidOperationException>(() => release.Plan("1.2.2", dir));
    Throws<InvalidOperationException>(() => release.Plan(version, "relative"));
    Throws<InvalidDataException>(() => Parse(both, draft: true));
    Throws<InvalidDataException>(() => Parse(both, prerelease: true));
    Throws<InvalidDataException>(() => Parse(both, tag: "v1.2.3-rc1"));
    Throws<InvalidDataException>(() => Parse([.. both, Entry(windows)]));
    var incomplete = Parse([Entry(windows), Entry(mac + ".sig"), Entry(windows + ".sig", state: "new")]);
    Check(!incomplete.HasPair, "Signature from another platform accepted");
    Throws<InvalidOperationException>(() => incomplete.Plan(version, dir));
    Throws<InvalidDataException>(() => Parse([Entry(windows), Entry(windows + ".sig", 8193)]).Plan(version, dir));
    Throws<InvalidDataException>(() => Parse([Entry(windows, hash: null), Entry(windows + ".sig")]).Plan(version, dir));
    Throws<InvalidDataException>(() => Parse([Entry(windows, 0), Entry(windows + ".sig")]).Plan(version, dir));
    Console.WriteLine("PASS stable release selection, platform pairs, version pinning, length and digest");
}

CheckReleaseAssets();
await CheckPublicDownload();
CheckFileDiagnostics();
CheckComparison();
SemanticTests.Run();
if (args is ["semantic"]) return;
GitUnityTests.Run();
ReviewPolicyTests.Run();
AgentOptionsTests.Run();
CheckHints();
var journal=new AgentJournal();
using(var metrics=new AgentMetrics(journal)){
    metrics.Command("sensitive-input");
    using var stage=AgentMetrics.Measure(AgentMetrics.Stage.Discovery);
    using var nested=AgentMetrics.Measure(AgentMetrics.Stage.Git);
    var active=System.Text.Json.JsonSerializer.Serialize(journal.Snapshot().Running);
    Check(active.Contains("Discovery")&&active.Contains("Git")&&!active.Contains("sensitive-input"),"Unexpected active diagnostic stages");
    metrics.Failure(new IOException("sensitive-text"));
}
var completed=journal.Snapshot();
Check(completed.Active==0&&completed.Failed==1&&completed.Total==1&&
    !System.Text.Json.JsonSerializer.Serialize(completed.Recent).Contains("sensitive"),"Unexpected diagnostic outcome");
var date=DateTimeOffset.UtcNow;
var thread=new LocalReview.Note("note","Game.cs","RIGHT",1,"Question","code","","","code","","","",date);
Check(thread.StatusAt(date.AddDays(60))=="pending","Unanswered comments must never expire");
var answered=thread with {Replies=[new("a","Done",date)]};
Check(answered.StatusAt(date.AddHours(24).AddTicks(-1))=="waiting","Reply quiet period shortened");
Check(answered.StatusAt(date.AddHours(24))=="archived"&&!answered.Resolved,"Quiet does not mean confirmed");
Check((thread with {ChangedAt=date}).StatusAt(date.AddDays(1))=="archived","Code edit quiet period");
Check((answered with {Replies=[..answered.Replies!,new("u","Again",date,true,true)]}).StatusAt(date.AddDays(30))=="pending",
    "User follow-up needs agent attention");
CheckHintCodec();
Console.WriteLine("PASS TypeHints and snapshot hint encoding");
CheckSnapshots();
ReviewProbe.Run();
ReviewProbe.Run(32, single: true);
ReviewProbe.Run(48, single: true, body: true, preview: true);
ReviewProbe.Run(48, single: true, body: true, preview: true, batch: true);
ReviewProbe.Run(48, single: true, body: true, preview: true, batch: true, crossAssembly: true);
Console.WriteLine("PASS SnapshotCodec and ReviewDelta");
