using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;

sealed partial class CodeIndex
{
    // Compute in bounded windows. The merge owns all shared maps, symbol IDs,
    // incoming edges and progress. File order is identical for any worker count.
    private static void OrderedTrees<T>(CSharpCompilation compilation, int workers,
        Func<SyntaxTree,int,T> visit, Action<SyntaxTree,T> merge)
    {
        var trees = compilation.SyntaxTrees;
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
