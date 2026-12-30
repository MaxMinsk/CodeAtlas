using System.Diagnostics;
using System.Text.Json;

// Exercise an actual incremental update with a shifted ID range, new references
// to borrowed members and many files writing to the same target.
internal static class ReviewProbe
{
    public static void Run(int files = 105, int rounds = 0, bool single = false, bool body = false, bool preview = false,
        bool batch = false, bool crossAssembly = false)
    {
        if (files is < 2 or > 5000 || rounds is < 0 or > 10) throw new ArgumentOutOfRangeException();
        var root = Directory.CreateTempSubdirectory("atlas-review-bind-");
        try
        {
            var git = new GitSource(root.FullName);
            git.Run("init", "-q", "-b", "develop");
            git.Run("config", "core.autocrlf", "false");
            string Folder(string name, params string[] references)
            {
                var dir = Directory.CreateDirectory(Path.Combine(root.FullName, "Assets", name));
                File.WriteAllText(Path.Combine(dir.FullName, name + ".asmdef"),
                    JsonSerializer.Serialize(new { name, references, autoReferenced = false }));
                return dir.FullName;
            }
            string Commit(string label)
            {
                git.Run("add", "Assets");
                git.Run("-c", "user.name=Demo", "-c", "user.email=test@example.invalid",
                    "commit", "--no-gpg-sign", "-qm", label);
                return git.Resolve("HEAD");
            }
            var client = Folder("AClient", "ZShared");
            var shared = Folder("ZShared");
            File.WriteAllText(Path.Combine(shared, "Contract.cs"), """
                public interface IValue { int Read(); }
                public class StableReader : IValue { public int Read() => 1; }
                public class Source {
                    public Source() {}
                    public static int Previous() => 4;
                    public int Next(int x) => x + 1;
                    public int Stable() => Next(8);
                }
                """);
            static string Client(int i) => $$"""
                    class Client{{i}} : IValue {
                        public int Read() {
                            var source = new Source();
                            return source.Next({{i}});
                        }
                    }
                    """;
            int edit = body ? files / 2 : 0;
            var targets = batch ? new[] { 0, 1, edit, files - 2, files - 1 }.Distinct().ToArray() :
                single ? [edit] : Enumerable.Range(0, files).ToArray();
            if (body)
                File.WriteAllText(Path.Combine(client, "Observer.cs"),
                    $"class Observer {{ public int See(Client{edit} c) => c.Read(); }}");
            for (int i = 0; i < files; i++)
                File.WriteAllText(Path.Combine(client, $"Client{i}.cs"), single && !targets.Contains(i)
                    ? Client(i) : $"class Client{i} {(body ? ": IValue" : "")} {{ public int Read() => Source.Previous(); }}");
            string basis = Commit("base");
            // New local declarations shift every retained ID, even for a one-file edit.
            foreach (var i in targets)
            {
                var code = Client(i);
                if (batch && i == 0)
                    code = code.Replace("source.Next(0)", "source.Next(new Client1().Read())");
                File.WriteAllText(Path.Combine(client, $"Client{i}.cs"), code);
            }
            if (crossAssembly)
            {
                var contract = Path.Combine(shared, "Contract.cs");
                File.WriteAllText(contract, File.ReadAllText(contract).Replace("=> 4;", "{ int n = 4; return n; }\n"));
            }
            string head = Commit("head");
            Options Settings(int workers) => Options.Parse(["--repo", root.FullName, "--unity",
                "--offline", "--no-cache", "--index-workers", workers.ToString()]);
            CodeIndex Full(string sha)
            {
                var options = Settings(4);
                var graph = new UnityGraph(git, sha, options);
                var result = CodeIndex.Build(git, sha, options, graph, _ => {}, new ErrorSummary(), null, null, null);
                result.Unity = graph;
                return result;
            }
            var parent = Full(basis);
            if (body && rounds == 0)
            {
                var path = $"Assets/AClient/Client{edit}.cs";
                var inputs = new[] {
                    ("partial class C { int F() => 1; }", "partial class C { int F() => 2; }"),
                    ("class C { int F() => 1; }", "class C { long F() => 1; }"),
                    ("class C { int F() => 1; }", "class C { int F() => 1; int G() => 2; }"),
                    ("class C { int F() => 1; }", "class C { int F() => ; }")
                };
                foreach (var (left, right) in inputs)
                    if (AssemblyApi.MethodEdit(path, [left], [right], parent.Unity!, []) != null)
                        throw new InvalidOperationException("Unsafe file reuse for " + right);
            }
            parent.Profile = "review";
            parent.CacheIdentity = "basis";
            parent.PrepareReviews(parent.Unity!);
            var before = IndexProbe.Digest(parent);
            var full = Full(head);
            var paths = git.ChangedPaths(basis, head);
            var next = full.Symbols.Single(s => s.Name == "Next");
            if (paths.Length != targets.Length + (crossAssembly ? 1 : 0) || next.Id == parent.Symbols.Single(s => s.Name == "Next").Id ||
                next.Usages.Count != files + 1 || full.Errors != 0 ||
                full.Symbols.Single(s => s.Name == "IValue").Implementations.Count != files + 1)
                throw new InvalidOperationException("Expected ID shifts, shared calls and interface implementations");

            void Verify(CodeIndex index,UnityGraph graph)
            {
                // Match IndexSession.Publish after both compilation and deserialization.
                index.Unity=graph;
                if (index.References != full.References || index.Errors != full.Errors ||
                    index.Symbols.Count != full.Symbols.Count || index.Files.Count != full.Files.Count)
                    throw new InvalidOperationException("Different review totals");
                foreach (var query in new[]{
                    new AgentQuery("outline","Contract.cs","Assets/ZShared/Contract.cs"),
                    new AgentQuery("impact","Source.Next",Depth:2),
                    new AgentQuery("trace",$"Client{edit}.Read","Assets/AClient/Client"+edit+".cs",Destination:"Source.Next")
                }){
                    if(JsonSerializer.Serialize(query.Run(full))!=JsonSerializer.Serialize(query.Run(index)))
                        throw new InvalidOperationException("CLI graph mismatch after ID shift: "+query.Command);
                }
                foreach (var expected in full.Symbols)
                {
                    var actual = index.Symbol(expected.Id);
                    if (expected.Declaration != actual.Declaration || expected.Signature != actual.Signature ||
                        !expected.Usages.SequenceEqual(actual.Usages) || !expected.Calls.SequenceEqual(actual.Calls) ||
                        !expected.Implementations.SequenceEqual(actual.Implementations))
                        throw new InvalidOperationException($"Different review edges for {expected.Signature}. " +
                            $"First usage {actual.Usages.FirstOrDefault()?.File}, expected {expected.Usages.FirstOrDefault()?.File}. " +
                            $"Equal usage sets: {actual.Usages.ToHashSet().SetEquals(expected.Usages)}");
                }
                foreach (var (path, file) in full.Files)
                {
                    var actual = index.Files[path];
                    var tokens = index.Tokens(actual);
                    if (tokens.Length != file.Tokens.Length || !file.Hints.SequenceEqual(actual.Hints) ||
                        file.Tokens.Where((row, line) => !row.SequenceEqual(tokens[line])).Any() ||
                        JsonSerializer.Serialize(full.Members(file)) != JsonSerializer.Serialize(index.Members(actual)))
                        throw new InvalidOperationException($"Different review tokens or members in {path}");
                }
            }

            void Update(int workers, bool review, bool measure)
            {
                var options = Settings(workers);
                var graph = new UnityGraph(git, head, options, previous: review ? parent.Unity : null, changedPaths: paths);
                var prepared = preview && review ? new IndexPreview(git, options, head, graph, parent) : null;
                var timer = Stopwatch.StartNew();
                long declarations = -1, references = -1;
                int bound = 0;
                void Progress(Stage stage)
                {
                    if (stage.Number == 1 && declarations < 0) declarations = timer.ElapsedMilliseconds;
                    if (stage.Number == 2 && references < 0)
                    {
                        references = timer.ElapsedMilliseconds;
                        bound = stage.Total;
                    }
                }
                var result = CodeIndex.Update(git, head, options, graph, parent, Progress, new ErrorSummary(), prepared, review,
                    reason => throw new InvalidOperationException(reason), null)!;
                timer.Stop();
                if (result.IsOverlay != review || result.Incremental?.Rebuilt != (crossAssembly ? 2 : 1) ||
                    result.Incremental.Reused != (crossAssembly ? 0 : 1))
                    throw new InvalidOperationException("Unexpected rebuilt assembly count");
                if (bound != (body ? paths.Length : files) ||
                    result.Incremental.ReusedFilesInAssembly != (body ? files + 1 - targets.Length : 0))
                    throw new InvalidOperationException($"Unexpected binding scope for {files} callers: {bound} files");
                Verify(result,graph);
                if (measure) Console.WriteLine($"REVIEW_PROBE {workers} {timer.ElapsedMilliseconds} {bound} {declarations} {references-declarations} {timer.ElapsedMilliseconds-references}");
                if (review && rounds == 0)
                {
                    using var bytes = new MemoryStream();
                    result.WriteSnapshot(bytes, "review", parent);
                    bytes.Position = 0;
                    Verify(CodeIndex.ReadSnapshot(bytes, "review", head, git, parent),graph);
                }
                if (IndexProbe.Digest(parent) != before) throw new InvalidOperationException("Review changed base data");
            }
            if (rounds == 0)
            {
                foreach (int workers in new[] { 1, 2, 4, 8 }) Update(workers, true, false);
                Update(4, false, false);
                if (body && batch && !crossAssembly)
                {
                    // Changes may need an independent, dense HEAD while Code
                    // stays on another commit. Exercise both publication paths.
                    var options = Options.Parse(["--repo", root.FullName, "--unity", "--offline",
                        "--cache-dir", Path.Combine(root.FullName, ".cache")]);
                    var primary = new IndexSession(git, options, basis, "develop", "test");
                    primary.Publish(basis);
                    var digest = IndexProbe.Digest(primary.Current!);
                    foreach (var expected in new[] { "partial", "hit" })
                    {
                        var checkout = new IndexSession(git, options, head, "local", "test");
                        checkout.Publish(head, primary.Current);
                        var index = checkout.Current!;
                        if (index.IsOverlay || index.CacheIdentity == null || index.Incremental?.Mode != expected)
                            throw new InvalidOperationException($"Expected {expected} dense checkout graph");
                        Verify(index, index.Unity!);
                        if (IndexProbe.Digest(primary.Current!) != digest)
                            throw new InvalidOperationException("Checkout changed the primary graph");
                    }
                }
                if (body)
                {
                    // A disk snapshot has no live Roslyn compilations.
                    using var bytes = new MemoryStream();
                    parent.WriteSnapshot(bytes, "review", null);
                    bytes.Position = 0;
                    parent = CodeIndex.ReadSnapshot(bytes, "review", basis, git, null);
                    parent.Profile = "review";
                    parent.CacheIdentity = "basis";
                    parent.Unity = new UnityGraph(git, basis, Settings(4));
                    parent.PrepareReviews(parent.Unity);
                    before = IndexProbe.Digest(parent);
                    Update(4, true, false);
                }
            }
            else
            {
                Update(1, true, false);
                Update(4, true, false);
                for (int round = 0; round < rounds; round++)
                    foreach (int workers in round % 2 == 0 ? new[] { 1, 4 } : new[] { 4, 1 })
                        Update(workers, true, true);
            }
            Console.WriteLine($"PASS {files} callers, {full.References} references, full graph parity and immutable base");
        }
        finally
        {
            if (OperatingSystem.IsWindows())
                foreach (var file in root.EnumerateFiles("*", SearchOption.AllDirectories))
                    if (file.IsReadOnly) file.IsReadOnly = false;
            root.Delete(recursive: true);
        }
    }
}
