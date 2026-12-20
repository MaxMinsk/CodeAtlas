sealed partial class CodeIndex
{
    private sealed partial class Reuse
    {
        private (int Start, int Count) oldFile, newFile;

        // The compiler still sees every source file. Only the declaration and
        // reference passes are restricted to the edited syntax tree.
        public void DeclareFile(string name, Action declare)
        {
            int first, end;
            if (next.overlay != null)
            {
                var part = previous.directory!.Assemblies[name];
                first = part.Start;
                end = first + part.Count;
            }
            else
            {
                var symbols = groups![name];
                first = symbols.First().Id;
                end = symbols.Last().Id + 1;
            }
            int start = first;
            while (start < end && previous.Symbols[start].Declaration.File != Edit!.FilePath) start++;
            if (start == end) throw new InvalidDataException("Missing file declarations");
            int after = start + 1;
            while (after < end && previous.Symbols[after].Declaration.File == Edit!.FilePath) after++;
            RetainRange(first, start - first);
            oldFile = (start, after - start);
            int firstNew = next.Symbols.Count;
            declare();
            newFile = (firstNew, next.Symbols.Count - firstNew);
            RetainRange(after, end - after);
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

        // An old usage can point to a target the new file no longer mentions.
        // Visit the owning assembly and its outgoing targets, detaching only
        // records that actually received an edge from this file.
        private void RemoveFileEdges(Partition part, string path)
        {
            for (int i = part.Start; i < part.Start + part.Count; i++) Remove(i);
            foreach (int id in part.ExternalTargets) Remove(id);

            void Remove(int id)
            {
                var entry = previous.Symbols[id];
                bool touched = false;
                foreach (var hit in entry.Usages)
                {
                    if (hit.File != path) continue;
                    next.References--;
                    touched = true;
                }
                for (int i = 0; !touched && i < entry.Implementations.Count; i++)
                    touched = previous.implementationOrigins.GetValueOrDefault((id, i), entry.Implementations[i].File) == path;
                if (touched && entry.Declaration.File != path) Writable(Map(id));
            }
        }
    }
}
