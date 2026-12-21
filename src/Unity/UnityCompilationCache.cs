using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;

sealed partial class UnityGraph
{
    // Keep one dependency-closed set on the primary branch. Reviews borrow it
    // while compiling, never pinning their own version of the Roslyn graph.
    // Compilation references preserve SourceTree locations in broken projects
    // too, so navigation uses the same lookup path as a fresh index.
    private sealed class CompilationCache
    {
        private readonly Dictionary<string,CSharpCompilation> entries=new(StringComparer.Ordinal);
        private readonly long budget=Math.Min(512L*1024*1024,GC.GetGCMemoryInfo().TotalAvailableMemoryBytes/6);
        private long retained;

        // Concurrent PRs and the local overlay can warm the same restored branch.
        public CSharpCompilation? Get(string name)
        {
            lock (entries) return entries.GetValueOrDefault(name);
        }

        public void Retain(CSharpCompilation compilation)
        {
            lock (entries) RetainUnderLock(compilation);
        }

        private void RetainUnderLock(CSharpCompilation compilation)
        {
            // Roslyn owns lazy caches. Limit estimated residency as well as the
            // number of retained assemblies, and stop admission under pressure.
            if (entries.Count>=2048 || retained>=budget || entries.ContainsKey(compilation.AssemblyName!)) return;
            long estimate=64*1024;
            foreach(var tree in compilation.SyntaxTrees)
                estimate+=2048+24L*tree.Length;
            estimate+=256L*compilation.ExternalReferences.Length;
            if (estimate+retained>budget) return;
            var memory=GC.GetGCMemoryInfo();
            if (memory.HighMemoryLoadThresholdBytes>0 && memory.MemoryLoadBytes>=memory.HighMemoryLoadThresholdBytes &&
                estimate+retained>32L*1024*1024) return;
            // A compilation retains all transitive dependencies by reference.
            // Never retain unbudgeted objects via a cached consumer.
            foreach(var reference in compilation.ExternalReferences.OfType<CompilationReference>())
                if (!ReferenceEquals(reference.Compilation,entries.GetValueOrDefault(reference.Compilation.AssemblyName!))) return;
            entries.Add(compilation.AssemblyName!,compilation);
            retained+=estimate;
        }
    }

    private readonly CompilationCache branchCache=new();
    private CompilationCache? borrow;
    private readonly Dictionary<string,CSharpCompilation> edited=new(StringComparer.Ordinal);
    private HashSet<string>? stable;
    private int cachedAssemblies,cachedFiles;

    public void PrepareFullIndex()
    {
        stable=null;
        borrow=null;
        edited.Clear();
        cachedAssemblies=cachedFiles=0;
    }

    // Source trees are immutable. A changed reference requires a new binding
    // even when a consumer's own text and preprocessing options are identical.
    public Dictionary<string,SyntaxTree> UnchangedTrees(HashSet<string> parse,HashSet<string> changed)
    {
        var trees=new Dictionary<string,SyntaxTree>(StringComparer.Ordinal);
        if (borrow==null) return trees;
        foreach (var name in parse)
        {
            if (borrow.Get(name) is not {} old) continue;
            foreach (var tree in old.SyntaxTrees)
            {
                var path=tree.FilePath;
                if (changed.Contains(path) || Owner(path)!=name || !tree.Options.Equals(units[name].Parse)) continue;
                trees.Add(path,tree);
            }
        }
        return trees;
    }

    // CodeIndex.Update only enters here after checking the compilation profile,
    // graph, active assembly set and changed paths. Even an API-compatible body
    // change can move a declaration, so invalidate all consumers' compilations.
    public HashSet<string> PrepareReuse(UnityGraph? previous,HashSet<string> required,HashSet<string> affected,
        IReadOnlyDictionary<string,SyntaxTree>? edits=null)
    {
        PrepareFullIndex();
        var parse=new HashSet<string>(required,StringComparer.Ordinal);
        if (previous==null || previous.HasCycles || previous.ProfileKey!=ProfileKey) return parse;
        stable=new HashSet<string>(AssemblyOrder,StringComparer.Ordinal);
        stable.ExceptWith(Dependents(affected));
        borrow=previous.branchCache;
        // Never borrow a consumer with a changed dependency. Its references
        // still point at the old trees, including obsolete source positions.
        if (edits!=null)
        {
            foreach (var group in edits.Values.GroupBy(t=>Owner(t.FilePath)!))
            {
                var name=group.Key;
                if (units[name].Dependencies.Any(dep=>units[dep].Files>0 && !stable.Contains(dep)) ||
                    borrow.Get(name) is not {} cached || cached.SyntaxTrees.Length!=FileCount(name)) continue;
                var replacement=cached;
                int count=0;
                foreach (var tree in cached.SyntaxTrees)
                {
                    if (!edits.TryGetValue(tree.FilePath,out var editedTree)) continue;
                    if (!tree.Options.Equals(editedTree.Options)) break;
                    replacement=replacement.ReplaceSyntaxTree(tree,editedTree);
                    count++;
                }
                if (count!=group.Count()) continue;
                edited.Add(name,replacement);
                parse.Remove(name);
                cachedFiles+=cached.SyntaxTrees.Length-count;
            }
        }
        foreach (var unit in compilationOrder)
        {
            if (!stable.Contains(unit.Name) || borrow.Get(unit.Name) is not {} compilation) continue;
            if (!review) branchCache.Retain(compilation);
            if (!parse.Remove(unit.Name)) continue;
            cachedAssemblies++;
            cachedFiles+=unit.Files;
        }
        return parse;
    }
}
