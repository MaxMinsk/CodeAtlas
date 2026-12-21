using System.Text;

static class GitUnityTests
{
    public static void Run()
    {
        CheckBatch();
        CheckCompilationPlan();
        Console.WriteLine("PASS Git blob framing, shared budget and Unity compilation planning");
    }

    private static void Check(bool condition, string message)
    {
        if (!condition) throw new InvalidOperationException(message);
    }

    private static void CheckBatch()
    {
        using var stream = new MemoryStream();
        void Write(byte[] content)
        {
            stream.Write(Encoding.ASCII.GetBytes($"{new string('a',64)} blob {content.Length}\n"));
            stream.Write(content);
            stream.WriteByte(10);
        }
        Write(new byte[65545]);
        Write([0,10,128]);
        Write([1,2]);
        Write([42]);
        Write([]);
        stream.Position = 0;
        var batch = new GitBlobBatch(stream,1,6);
        Check(batch.Read("Large",out var size)==null && size==65545,"Lost skipped object size");
        Check(batch.Local([2,3]) is [2,3],"Local blob rejected");
        Check(batch.Read("Binary",out _) is [0,10,128],"Did not drain oversized object");
        Check(batch.Read("OverBudget",out _)==null && batch.Local([2,2])==null,"Byte budget not shared");
        Check(batch.Read("Small",out _) is [42],"Rejected objects spent budget");
        Check(batch.Read("Empty",out _) is [] && stream.Position==stream.Length,"Lost empty blob");
        stream.Position = 0;
        var limited = new GitBlobBatch(stream,1,long.MaxValue);
        Check(limited.Read("Large",out _)==null && limited.Local(new byte[1025])==null &&
            limited.Local(new byte[1024])!=null,"Per-file limit must apply independently of the batch budget");

        foreach (var invalid in new[] {
            "abc missing\n", "abc tree 0\n\n", "abc blob -1\n", "abc blob 1\nx!",
            "abc blob 7\nab", "abc blob 0", new string('a',129)+"\n" })
        {
            using var malformed = new MemoryStream(Encoding.ASCII.GetBytes(invalid));
            try { new GitBlobBatch(malformed,1,1024).Read("Invalid",out _); }
            catch (IOException) { continue; }
            throw new InvalidOperationException("Malformed cat-file response accepted");
        }
    }

    private static void CheckCompilationPlan()
    {
        Dictionary<string,string[]> graph = new(StringComparer.Ordinal) {
            ["Top"]=["Right","Left","Inactive"], ["Right"]=["Shared"], ["Left"]=["Shared"], ["Shared"]=[],
            ["A"]=["B"], ["B"]=["A"], ["Self"]=["Self"]
        };
        var plan = new UnityCompilationPlan(graph.Keys,name => graph[name]);
        Check(plan.Order.SequenceEqual(["B","A","Shared","Left","Right","Self","Top"]),"Unexpected compilation order");
        Check(plan.Cuts.SequenceEqual([("B","A"),("Self","Self")]),"Unexpected cycle cuts");
        var reversed = new UnityCompilationPlan(graph.Keys.Reverse(),name => graph[name].Reverse());
        Check(plan.Order.SequenceEqual(reversed.Order) && plan.Cuts.SequenceEqual(reversed.Cuts),
            "Assembly enumeration order changed the compilation plan");
        Check(graph["B"] is ["A"] && graph["Self"] is ["Self"],"Changed the input graph");
        var depths = plan.Depths();
        Check(depths["B"]==0 && depths["A"]==1 && depths["Top"]==2,"Invalid compilation depths");
        Check(plan.Dependencies(["Top"]).SetEquals(["Top","Left","Right","Shared"]),"Inactive input or lost dependency");
        Check(plan.Dependents(["Shared"]).SetEquals(["Shared","Left","Right","Top"]),"Lost diamond dependents");
        Check(plan.Dependents(["A","Retired"]).SetEquals(["A","Retired"]),"Stale cycle or retired assembly");
        Check(plan.Dependencies(["B"]).SetEquals(["B"]),"Cut edge still active");
    }
}
