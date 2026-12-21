sealed partial class CodeIndex
{
    private sealed partial class Reuse
    {
        // RestoreEdges appends retained sources first. When the first fresh edge
        // follows a retained one, remember the target for a stable merge. Never
        // rescan untouched symbols or reorder hits within a source file.
        private readonly HashSet<int> mixedUsages = [];
        private readonly HashSet<int> mixedImplementations = [];

        public void NoteUsage(SymbolEntry target)
        {
            if (target.Usages.Count > 0 && Retained(target.Usages[^1].File))
                mixedUsages.Add(target.Id);
        }

        public void NoteImplementation(SymbolEntry target)
        {
            int last = target.Implementations.Count - 1;
            if (last >= 0 && Retained(Origin(target, last)))
                mixedImplementations.Add(target.Id);
        }

        private string Origin(SymbolEntry target, int edge) =>
            next.implementationOrigins.GetValueOrDefault((target.Id, edge), target.Implementations[edge].File);

        public void OrderIncomingEdges()
        {
            if (mixedUsages.Count == 0 && mixedImplementations.Count == 0) return;
            var order = graph.AssemblyOrder.Select((name, i) => (name, i)).ToDictionary(x => x.name, x => x.i);
            // When one file was rebound, restore its original slot inside the
            // assembly as well. The fast path never adds, moves or drops files.
            var positions = Edit==null ? null : previous.directory?.FileIds ??
                previous.files.Select((f,i)=>(f.Path,i)).ToDictionary(x=>x.Path,x=>x.i);
            (int Assembly, int File) Rank(string file) => (order[graph.Owner(file)!], positions?[file] ?? 0);

            foreach (int id in mixedUsages)
            {
                var hits = next.Symbols[id].Usages;
                var sorted = hits.OrderBy(hit => Rank(hit.File)).ToArray();
                hits.Clear();
                hits.AddRange(sorted);
            }
            foreach (int id in mixedImplementations)
            {
                var entry = next.Symbols[id];
                // An inherited method's declaring class can live in a different
                // assembly from the class that implements the interface.
                var sorted = entry.Implementations.Select((hit, i) => (hit, origin: Origin(entry, i)))
                    .OrderBy(edge => Rank(edge.origin)).ToArray();
                for (int i = 0; i < sorted.Length; i++)
                {
                    var (hit, origin) = sorted[i];
                    entry.Implementations[i] = hit;
                    if (origin == hit.File) next.implementationOrigins.Remove((id, i));
                    else next.implementationOrigins[(id, i)] = origin;
                }
            }
        }
    }
}
