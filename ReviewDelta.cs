sealed partial class CodeIndex
{
    // The delta is a single hop to the branch. Dense symbol IDs are local to a
    // snapshot, so an insertion can renumber every subsequent file. Store runs
    // of ID translations, then copy only records equal AFTER that translation.
    private sealed class ReviewDelta(CodeIndex parent, int count,Overlay? overlay=null)
    {
        public Overlay? Graph => overlay;
        private readonly int[] oldForNew = new int[count];
        private readonly int[] newForOld = overlay==null ? new int[parent.Symbols.Count] : [];
        private readonly Dictionary<string,int> filesByPath = overlay?.Basis.directory?.FileIds ?? new(StringComparer.Ordinal);

        private void Link(int oldId,int id)
        {
            oldForNew[id]=oldId+1;
            newForOld[oldId]=id+1;
        }

        public static ReviewDelta Prepare(CodeIndex parent, CodeIndex current)
        {
            if(current.overlay!=null) return new ReviewDelta(parent,0,current.overlay);
            var plan=new ReviewDelta(parent,current.Symbols.Count);
            for (int i=0;i<parent.files.Count;i++) plan.filesByPath.Add(parent.files[i].Path,i);
            if (ReferenceEquals(current.Symbols,parent.Symbols))
            {
                for (int i=0;i<current.Symbols.Count;i++) plan.Link(i,i);
                return plan;
            }
            // Declaration order is contiguous per source file. Matching prefix
            // and suffix is a compression hint only. Every copied record is
            // checked, including coordinates, labels, text and all graph edges.
            var spans=new Dictionary<string,(int Start,int End)>(StringComparer.Ordinal);
            for (int i=0;i<parent.Symbols.Count;)
            {
                int start=i;
                string path=parent.Symbols[i++].Declaration.File;
                while (i<parent.Symbols.Count && parent.Symbols[i].Declaration.File==path) i++;
                spans[path]=(start,i);
            }
            bool Match(int a,int b)
            {
                var left=parent.Symbols[a];
                var right=current.Symbols[b];
                return left.Name==right.Name && left.Kind==right.Kind && left.Signature==right.Signature;
            }
            for (int i=0;i<current.Symbols.Count;)
            {
                int start=i;
                string path=current.Symbols[i++].Declaration.File;
                while (i<current.Symbols.Count && current.Symbols[i].Declaration.File==path) i++;
                if (!spans.TryGetValue(path,out var span)) continue;
                int end=i;
                while (start<end && span.Start<span.End && Match(span.Start,start))
                    plan.Link(span.Start++,start++);
                while (start<end && span.Start<span.End && Match(span.End-1,end-1))
                    plan.Link(--span.End,--end);
            }
            return plan;
        }

        public void Write(BinaryWriter w)
        {
            w.Write(parent.Sha);
            w.Write(parent.Profile!);
            w.Write(parent.CacheIdentity!);
            if(overlay!=null)
            {
                w.Write(-1);
                overlay.Write(w);
                return;
            }
            w.Write(oldForNew.Length);
            for (int i=0;i<oldForNew.Length;)
            {
                int start=i, old=oldForNew[i++]-1;
                if (old<0) continue;
                while (i<oldForNew.Length && oldForNew[i]==old+i-start+1) i++;
                w.Write7BitEncodedInt(i-start);
                w.Write7BitEncodedInt(old);
                w.Write7BitEncodedInt(start);
            }
            w.Write7BitEncodedInt(0);
        }

        public static ReviewDelta Read(BinaryReader r,CodeIndex parent)
        {
            if (r.ReadString()!=parent.Sha || r.ReadString()!=parent.Profile || r.ReadString()!=parent.CacheIdentity)
                throw new InvalidDataException("Review base changed");
            int count=r.ReadInt32();
            if(count==-1)return new ReviewDelta(parent,0,Overlay.Read(r,parent));
            if(count<0)throw new InvalidDataException("Bad delta length");
            var plan=new ReviewDelta(parent,count);
            while (true)
            {
                int size=r.Read7BitEncodedInt();
                if (size==0) break;
                int old=r.Read7BitEncodedInt(), start=r.Read7BitEncodedInt();
                if (size<0 || old<0 || start<0 || size>plan.oldForNew.Length-start || size>plan.newForOld.Length-old)
                    throw new InvalidDataException("Invalid review ID range");
                for (int j=0;j<size;j++) plan.Link(old+j,start+j);
            }
            return plan;
        }

        public SourceFile? File(int old)
        {
            var source=parent.files[old];
            if(overlay!=null)return source;
            SourceFile? copy=null;
            for (int i=0;i<source.Tokens.Length;i++)
            {
                var row=source.Tokens[i];
                if (row==null) continue;
                Piece[]? changed=null;
                for (int j=0;j<row.Length;j++)
                {
                    if (row[j].Id is not int id) continue;
                    int target=newForOld[id]-1;
                    if (target<0) return null;
                    if (target==id) continue;
                    changed??=(Piece[])row.Clone();
                    changed[j]=row[j] with { Id=target };
                }
                if (changed==null) continue;
                if (copy==null)
                {
                    copy=new SourceFile(source.Path,source.Lines) { Hints=source.Hints };
                    source.Tokens.CopyTo(copy.Tokens,0);
                }
                copy.Tokens[i]=changed;
            }
            if (copy==null && source.Members.All(id=>newForOld[id]==id+1)) return source;
            if (copy==null)
            {
                copy=new SourceFile(source.Path,source.Lines) { Hints=source.Hints };
                source.Tokens.CopyTo(copy.Tokens,0);
            }
            foreach (var id in source.Members)
            {
                if (newForOld[id]==0) return null;
                copy.Members.Add(newForOld[id]-1);
            }
            return copy;
        }

        public int FileMatch(SourceFile file,out SourceFile? mapped)
        {
            mapped=file;
            if (!filesByPath.TryGetValue(file.Path,out int old)) return -1;
            var original=parent.files[old];
            if (ReferenceEquals(file,original)) return old;
            if(overlay!=null)return -1;
            if (!file.Hints.AsSpan().SequenceEqual(original.Hints)) return -1;
            if (!ReferenceEquals(file.Lines,original.Lines) && !file.Lines.SequenceEqual(original.Lines)) return -1;
            mapped=File(old);
            if (mapped==null || !mapped.Members.SequenceEqual(file.Members)) return -1;
            for (int i=0;i<file.Tokens.Length;i++)
            {
                var a=mapped.Tokens[i]; var b=file.Tokens[i];
                if (ReferenceEquals(a,b)) continue;
                if (a==null || b==null || !a.AsSpan().SequenceEqual(b)) return -1;
            }
            return old;
        }

        private List<Hit>? Translate(List<Hit> edges)
        {
            List<Hit>? copy=null;
            for (int i=0;i<edges.Count;i++)
            {
                if (edges[i].Id is not int old) continue;
                int id=newForOld[old]-1;
                if (id<0) return null;
                if (old==id) continue;
                copy??=new List<Hit>(edges);
                copy[i]=edges[i] with {Id=id};
            }
            return copy ?? edges;
        }

        public SymbolEntry? Symbol(int id)
        {
            if(overlay!=null)return parent.Symbols[overlay.Original(id)];
            int old=oldForNew[id]-1;
            if (old<0) return null;
            var previous=parent.Symbols[old];
            var calls=Translate(previous.Calls);
            var usages=Translate(previous.Usages);
            var implementations=Translate(previous.Implementations);
            if (calls==null || usages==null || implementations==null) return null;
            if (old==id && calls==previous.Calls && usages==previous.Usages && implementations==previous.Implementations)
                return previous;
            return previous with {Id=id,Declaration=previous.Declaration with {Id=id},
                Calls=calls,Usages=usages,Implementations=implementations};
        }

        public bool SymbolMatch(SymbolEntry entry,out SymbolEntry? mapped)
        {
            if(overlay!=null)
            {
                mapped=entry;
                return overlay.Shared(entry);
            }
            mapped=Symbol(entry.Id);
            return mapped!=null && (ReferenceEquals(mapped,entry) ||
                (entry.Name==mapped.Name && entry.Signature==mapped.Signature && entry.Kind==mapped.Kind &&
                 entry.Declaration==mapped.Declaration && entry.Usages.SequenceEqual(mapped.Usages) &&
                 entry.Calls.SequenceEqual(mapped.Calls) && entry.Implementations.SequenceEqual(mapped.Implementations)));
        }
    }
}
