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

        public CSharpCompilation? Get(string name)=>entries.GetValueOrDefault(name);

        public void Retain(CSharpCompilation compilation)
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
                if (!ReferenceEquals(reference.Compilation,Get(reference.Compilation.AssemblyName!))) return;
            entries.Add(compilation.AssemblyName!,compilation);
            retained+=estimate;
        }
    }

    private readonly CompilationCache branchCache=new();
    private CompilationCache? borrow;
    private CSharpCompilation? edited;
    private HashSet<string>? stable;
    private int cachedAssemblies,cachedFiles;

    public void PrepareFullIndex()
    {
        stable=null;
        borrow=null;
        edited=null;
        cachedAssemblies=cachedFiles=0;
    }

    // CodeIndex.Update only enters here after checking the compilation profile,
    // graph, active assembly set and changed paths. Even an API-compatible body
    // change can move a declaration, so invalidate all consumers' compilations.
    public HashSet<string> PrepareReuse(UnityGraph? previous,HashSet<string> required,HashSet<string> affected,
        SyntaxTree? edit=null)
    {
        PrepareFullIndex();
        var parse=new HashSet<string>(required,StringComparer.Ordinal);
        if (previous==null || previous.HasCycles || previous.ProfileKey!=ProfileKey) return parse;
        stable=new HashSet<string>(AssemblyOrder,StringComparer.Ordinal);
        stable.ExceptWith(Dependents(affected));
        borrow=previous.branchCache;
        // A proven method edit keeps every other input to this compilation.
        // ReplaceSyntaxTree returns a new compilation and preserves tree order.
        if (edit!=null && Owner(edit.FilePath) is {} name && borrow.Get(name) is {} cached &&
            cached.SyntaxTrees.Length==FileCount(name) &&
            cached.SyntaxTrees.FirstOrDefault(t=>t.FilePath==edit.FilePath) is {} original &&
            original.Options.Equals(edit.Options))
        {
            edited=cached.ReplaceSyntaxTree(original,edit);
            parse.Remove(name);
            cachedFiles+=cached.SyntaxTrees.Length-1;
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
