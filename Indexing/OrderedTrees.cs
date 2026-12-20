using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;

sealed partial class CodeIndex
{
    // Small independent assemblies can occupy one worker each. The only
    // operations deferred here are the same ordered merges used for files.
    private sealed class AssemblyLane(int slot)
    {
        public int Slot { get; } = slot;
        public List<Action> Merges { get; } = [];
    }

    private static void VisitAssemblies(CSharpCompilation[] ordered, int workers,
        Dictionary<string,int>? depths, Action<CSharpCompilation,AssemblyLane?> visit)
    {
        // Equal depths rule out direct and transitive dependencies, regardless
        // of which assembly appears first in stable symbol order.
        for (int start=0; start<ordered.Length;)
        {
            int count=1;
            if (depths!=null && ordered[start].SyntaxTrees.Length<=12)
            {
                int depth=depths[ordered[start].AssemblyName!];
                int chars=ordered[start].SyntaxTrees.Sum(t=>t.Length);
                while (count<workers && start+count<ordered.Length)
                {
                    var next=ordered[start+count];
                    if (next.SyntaxTrees.Length>12 || depths[next.AssemblyName!]!=depth) break;
                    chars+=next.SyntaxTrees.Sum(t=>t.Length);
                    if (chars>1024*1024) break;
                    count++;
                }
            }
            if (count==1) visit(ordered[start],null);
            else
            {
                var lanes=new AssemblyLane[count];
                int offset=start;
                Parallel.For(0,count,i=>
                {
                    lanes[i]=new AssemblyLane(i);
                    visit(ordered[offset+i],lanes[i]);
                });
                foreach (var lane in lanes)
                    foreach (var merge in lane.Merges) merge();
            }
            start+=count;
        }
    }

    // Compute in bounded windows. The merge owns all shared maps, symbol IDs,
    // incoming edges and progress. File order is identical for any worker count.
    private static void OrderedTrees<T>(CSharpCompilation compilation, int workers, AssemblyLane? lane,
        SyntaxTree? edit, Func<SyntaxTree,int,T> visit, Action<SyntaxTree,T> merge)
    {
        if (edit!=null)
        {
            merge(edit,visit(edit,0));
            return;
        }
        var trees = compilation.SyntaxTrees;
        if (lane!=null)
        {
            foreach (var tree in trees)
            {
                var result=visit(tree,lane.Slot);
                lane.Merges.Add(()=>merge(tree,result));
            }
            return;
        }
        if (workers == 1 || trees.Length < 2)
        {
            foreach (var tree in trees) merge(tree, visit(tree,0));
            return;
        }
        var results = new T[Math.Min(trees.Length, workers * 12)];
        for (int start = 0; start < trees.Length;)
        {
            // Avoid buffering dozens of large generated files before reporting progress.
            int offset = start, count = 0, chars = 0;
            while (count < results.Length && start + count < trees.Length && chars < 1024 * 1024)
                chars += trees[start + count++].Length;
            int cursor = -1;
            Parallel.For(0, Math.Min(workers,count), worker =>
            {
                int i;
                while ((i = Interlocked.Increment(ref cursor)) < count)
                    results[i] = visit(trees[offset+i], worker);
            });
            for (int i = 0; i < count; i++)
                merge(trees[offset+i], results[i]);
            Array.Clear(results);
            start += count;
        }
    }
}
