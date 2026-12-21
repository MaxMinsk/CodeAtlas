using System.Collections.Immutable;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;

sealed partial class CodeIndex
{
    // A signature match alone does not make a file safe to skip. New private
    // members can affect overload resolution in the same assembly, for example.
    private sealed record MethodEdits(IReadOnlyDictionary<string,SyntaxTree> Trees, int ReusedFiles)
    {
        // Bound speculative parsing and Roslyn tree replacements for large diffs.
        private const int MaxBatch = 16;

        public static MethodEdits? TryCreate(UnityGraph graph, CodeIndex previous,
            Dictionary<string,string?> owners, HashSet<string> changed, HashSet<string> direct,
            Dictionary<string,string[]> updated, Dictionary<string,Dictionary<(int,int),(int,int)>> moves)
        {
            if (changed.Count is 0 or > MaxBatch || direct.Any(previous.assemblyErrors.ContainsKey)) return null;
            int saved = direct.Sum(graph.FileCount) - changed.Count;
            if (saved <= 0) return null;
            var trees = new Dictionary<string,SyntaxTree>(StringComparer.Ordinal);
            foreach (string path in changed)
            {
                if (owners.GetValueOrDefault(path) is not {} owner || graph.Owner(path) != owner ||
                    !previous.Files.TryGetValue(path, out var old) || old.Members.Count == 0 ||
                    !updated.TryGetValue(path, out var current)) return null;
                var tree = AssemblyApi.MethodEdit(path, old.Lines, current, graph, moves[path] = []);
                if (tree == null) return null;
                trees.Add(path, tree);
            }
            return new(trees, saved);
        }

        // Use compiler order for both passes. A mismatch invalidates the fast
        // path rather than silently borrowing symbols from a missing input.
        public Dictionary<string,ImmutableArray<SyntaxTree>> SelectTrees(CSharpCompilation[] compilations)
        {
            var result = compilations.ToDictionary(c => c.AssemblyName!,
                c => c.SyntaxTrees.Where(t => Trees.ContainsKey(t.FilePath)).ToImmutableArray());
            if (result.Values.Any(group => group.IsEmpty) || result.Values.Sum(group => group.Length) != Trees.Count)
                throw new InvalidDataException("Edited source missing from compilation");
            return result;
        }
    }
}
