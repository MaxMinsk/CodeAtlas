// Only assemblies with indexed sources participate. Keep compilation order
// separate from the input order used to assign stable symbol IDs.
internal sealed class UnityCompilationPlan
{
    public static UnityCompilationPlan Empty { get; } = new([], _ => []);
    private readonly Dictionary<string,string[]> inputs = new(StringComparer.Ordinal);
    private readonly List<string> order = [];
    private readonly List<(string From,string To)> cuts = [];
    private readonly Lazy<ILookup<string,string>> dependents;
    public IReadOnlyList<string> Order => order;
    public IReadOnlyList<(string From,string To)> Cuts => cuts;

    public UnityCompilationPlan(IEnumerable<string> active, Func<string,IEnumerable<string>> dependencies)
    {
        foreach (var name in active) inputs.Add(name, []);
        foreach (var name in inputs.Keys)
            inputs[name] = dependencies(name).Where(inputs.ContainsKey).Order(StringComparer.Ordinal).ToArray();
        Sort();
        // API checks and compilation reuse ask for different reverse closures
        // of the same graph. Full builds need no reverse lookup.
        dependents = new(() => inputs.SelectMany(entry => entry.Value.Select(dep => (dep, entry.Key)))
            .ToLookup(edge => edge.dep, edge => edge.Key, StringComparer.Ordinal));
    }

    private void Sort()
    {
        // Iterative DFS avoids consuming the call stack on deep package graphs.
        var visited = new HashSet<string>(StringComparer.Ordinal);
        var visiting = new HashSet<string>(StringComparer.Ordinal);
        var pending = new Stack<(string Name,string[] Dependencies,int Index)>();
        void Enter(string name)
        {
            visited.Add(name);
            visiting.Add(name);
            pending.Push((name, inputs[name], 0));
        }

        foreach (var root in inputs.Keys.Order(StringComparer.Ordinal))
        {
            if (visited.Contains(root)) continue;
            Enter(root);
            while (pending.TryPop(out var frame))
            {
                var (name, dependencies, index) = frame;
                if (index == dependencies.Length)
                {
                    visiting.Remove(name);
                    order.Add(name);
                    continue;
                }
                var dep = dependencies[index];
                pending.Push((name, dependencies, index+1));
                if (visiting.Contains(dep))
                {
                    cuts.Add((name,dep));
                    inputs[name] = inputs[name].Where(other => other != dep).ToArray();
                }
                else if (!visited.Contains(dep)) Enter(dep);
            }
        }
    }

    public Dictionary<string,int> Depths()
    {
        var depths = new Dictionary<string,int>(StringComparer.Ordinal);
        foreach (var name in order)
        {
            int depth = 0;
            foreach (var dep in inputs[name]) depth = Math.Max(depth,depths[dep]+1);
            depths.Add(name,depth);
        }
        return depths;
    }

    public HashSet<string> Dependencies(IEnumerable<string> roots) =>
        Closure(roots, name => inputs.GetValueOrDefault(name) ?? []);

    public HashSet<string> Dependents(IEnumerable<string> roots) =>
        Closure(roots, name => dependents.Value[name]);

    private static HashSet<string> Closure(IEnumerable<string> roots, Func<string,IEnumerable<string>> neighbors)
    {
        // Retired roots still invalidate old references even without live edges.
        var result = new HashSet<string>(roots,StringComparer.Ordinal);
        var pending = new Stack<string>(result);
        while (pending.TryPop(out var name))
            foreach (var neighbor in neighbors(name))
                if (result.Add(neighbor)) pending.Push(neighbor);
        return result;
    }
}
