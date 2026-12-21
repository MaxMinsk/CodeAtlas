sealed partial class CodeIndex
{
    private sealed partial class Reuse
    {
        private readonly List<(int Old, int Current)> replacements = [];

        // Merge declarations in compilation order, even when workers finish
        // out of order. Borrow each gap as a contiguous range of old IDs.
        public sealed class DeclarationMerge(Reuse reuse, int start, int end)
        {
            private int cursor = start;

            public void BeforeFile(string path)
            {
                var symbols = reuse.Previous.Symbols;
                int first = cursor;
                while (cursor < end && symbols[cursor].Declaration.File != path) cursor++;
                if (cursor == end) throw new InvalidDataException("Missing file declarations");
                reuse.RetainRange(first, cursor - first);
                reuse.RecordReplacement(cursor);
                while (cursor < end && symbols[cursor].Declaration.File == path) cursor++;
            }

            public void Finish() => reuse.RetainRange(cursor, end - cursor);
        }

        private void RecordReplacement(int old) => replacements.Add((old, next.Symbols.Count));

        public DeclarationMerge? StartAssembly(string name)
        {
            if (Edits == null) return null;
            var part = previous.directory?.Assemblies[name];
            int first = part?.Start ?? groups![name].First().Id;
            int end = part != null ? first + part.Count : groups![name].Last().Id + 1;
            return new(this, first, end);
        }

        private IEnumerable<SymbolEntry> EditedSymbols(CodeIndex index)
        {
            foreach (var pair in replacements)
            {
                int start = index == previous ? pair.Old : pair.Current;
                string path = index.Symbols[start].Declaration.File;
                for (int i = start; i < index.Symbols.Count && index.Symbols[i].Declaration.File == path; i++)
                    yield return index.Symbols[i];
            }
        }

        private void RetainRange(int start, int count)
        {
            if (count == 0) return;
            if (next.overlay == null)
            {
                for (int i = start; i < start + count; i++) RetainSymbol(previous.Symbols[i]);
                return;
            }
            next.overlay.Borrow(start, count, next.Symbols.Count);
            next.Symbols.AddRange(System.Runtime.InteropServices.CollectionsMarshal.AsSpan(previous.Symbols).Slice(start, count));
        }

        // Visit each target once, even if two edited assemblies reference it.
        // A target in a rebuilt assembly is already covered by its own range.
        private void RemoveFileEdges(Dictionary<string,Partition> parts)
        {
            var external = rebuild.Count > 1 ? new HashSet<int>() : null;
            foreach (var name in rebuild)
            {
                var part = parts[name];
                for (int i = part.Start; i < part.Start + part.Count; i++) Remove(i);
                foreach (int id in part.ExternalTargets)
                    if (external == null || (!rebuild.Contains(owners[previous.Symbols[id].Declaration.File]!) && external.Add(id)))
                        Remove(id);
            }

            void Remove(int id)
            {
                var entry = previous.Symbols[id];
                bool touched = false;
                foreach (var hit in entry.Usages)
                {
                    if (!Edits!.Trees.ContainsKey(hit.File)) continue;
                    next.References--;
                    touched = true;
                }
                for (int i = 0; !touched && i < entry.Implementations.Count; i++)
                    touched = Edits!.Trees.ContainsKey(previous.implementationOrigins.GetValueOrDefault((id, i), entry.Implementations[i].File));
                if (touched && Retained(entry.Declaration.File)) Writable(Map(id));
            }
        }
    }
}
