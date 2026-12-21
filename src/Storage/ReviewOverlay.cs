// The primary graph owns immutable symbol records. A review borrows whole
// assembly ranges, replacing just the records with changed incoming edges.
// Dense IDs exist only at the API boundary. Borrowed objects keep their base
// IDs even when inserting a declaration shifts every subsequent public ID.
sealed partial class CodeIndex
{
    private GraphDirectory? directory;
    private Overlay? overlay;
    public bool IsOverlay => overlay!=null;

    // Build the reverse assembly links once with the primary, never on each
    // review. In particular a cold primary restored from disk needs them too.
    public void PrepareReviews(UnityGraph graph)
    {
        if(directory==null && !DocumentsOnly && !graph.HasCycles && graph.ActiveNames.Length>1)
            directory=new GraphDirectory(this,graph);
    }

    private sealed class Partition
    {
        public int Start;
        public int Count;
        public long References;
        public readonly HashSet<int> ExternalTargets=[];
    }

    private sealed class GraphDirectory
    {
        public readonly Dictionary<string,Partition> Assemblies=new(StringComparer.Ordinal);
        public readonly Dictionary<string,string?> Owners=new(StringComparer.Ordinal);
        public readonly Dictionary<string,int> FileIds=new(StringComparer.Ordinal);
        public GraphDirectory(CodeIndex basis,UnityGraph graph)
        {
            for(int i=0;i<basis.files.Count;i++)
            {
                var path=basis.files[i].Path;
                FileIds.Add(path,i);
                var name=Owners[path]=graph.Owner(path);
                if(name!=null && !Assemblies.ContainsKey(name))Assemblies.Add(name,new Partition());
            }
            foreach(var s in basis.Symbols)
            {
                string owner=Owners[s.Declaration.File]!;
                var part=Assemblies[owner];
                if(part.Count==0)part.Start=s.Id;
                if(s.Id!=part.Start+part.Count) throw new InvalidDataException("Non-contiguous assembly symbols");
                part.Count++;
                foreach(var hit in s.Usages)
                {
                    var source=Assemblies[Owners[hit.File]!];
                    source.References++;
                    if(source!=part) source.ExternalTargets.Add(s.Id);
                }
                for(int j=0;j<s.Implementations.Count;j++)
                {
                    var path=basis.implementationOrigins.GetValueOrDefault((s.Id,j),s.Implementations[j].File);
                    var source=Assemblies[Owners[path]!];
                    if(source!=part) source.ExternalTargets.Add(s.Id);
                }
            }
        }
    }

    private sealed class Overlay(CodeIndex basis)
    {
        public CodeIndex Basis=>basis;
        // Ranges follow the same assembly order on both sides. Only a changed
        // assembly with unchanged consumers needs individual declaration links.
        private readonly List<(int Old,int End,int Offset)> ranges=[];
        public readonly Dictionary<int,int> Links=[];
        public HashSet<string> ChangedText=[];
        public bool Shared(SymbolEntry entry) => entry.Id<basis.Symbols.Count && ReferenceEquals(entry,basis.Symbols[entry.Id]);
        public bool Shared(SourceFile file) => ReferenceEquals(file,basis.Files.GetValueOrDefault(file.Path));

        public void Borrow(int old,int length,int start)
        {
            if(length==0)return;
            if(old<0 || length<0 || old>basis.Symbols.Count-length || start<0 || start>int.MaxValue-length)
                throw new InvalidDataException("Invalid assembly range");
            if(ranges.Count>0)
            {
                var last=ranges[^1];
                if(last.End>old || last.End+last.Offset>start) throw new InvalidDataException("Assembly order changed");
                if(last.End==old && last.Offset==start-old)
                {
                    ranges[^1]=(last.Old,old+length,last.Offset);
                    return;
                }
            }
            ranges.Add((old,old+length,start-old));
        }
        public int Map(int old) => Translate(old,false);
        public int Original(int id) => Translate(id,true);
        private int Translate(int id,bool reverse)
        {
            int left=0,right=ranges.Count-1;
            while(left<=right)
            {
                int i=(left+right)/2;
                var r=ranges[i];
                int key=reverse?id-r.Offset:id;
                if(key<r.Old) right=i-1;
                else if(key>=r.End) left=i+1;
                else return reverse?key:key+r.Offset;
            }
            if(!reverse && Links.TryGetValue(id,out int target))return target;
            throw new InvalidDataException("Missing review declaration mapping");
        }

        public void Write(BinaryWriter w)
        {
            w.Write(ranges.Count);
            foreach(var r in ranges){w.Write(r.Old);w.Write(r.End-r.Old);w.Write(r.Old+r.Offset);}
            w.Write(Links.Count);
            foreach(var (old,id) in Links){w.Write(old);w.Write(id);}
        }
        public static Overlay Read(BinaryReader r,CodeIndex basis)
        {
            var result=new Overlay(basis);
            for(int i=r.ReadInt32();i>0;i--)result.Borrow(r.ReadInt32(),r.ReadInt32(),r.ReadInt32());
            for(int i=r.ReadInt32();i>0;i--)result.Links.Add(r.ReadInt32(),r.ReadInt32());
            return result;
        }
    }

    private Hit Shift(Hit hit)
    {
        if(hit.Id is not int old)return hit;
        int id=overlay!.Map(old);
        return id==old?hit:hit with { Id=id };
    }
    private Hit Implementation(Hit hit)
    {
        int id=overlay!.Map(hit.Id!.Value);
        var d=Symbols[id].Declaration;
        return d.Id==id?d:d with {Id=id};
    }
    public SymbolEntry Symbol(int id)
    {
        var entry=Symbols[id];
        if(overlay==null || !overlay.Shared(entry))return entry;
        return entry with {
            Id=id, Declaration=Shift(entry.Declaration),Usages=entry.Usages.Select(Shift).ToList(),
            Calls=entry.Calls.Select(Shift).ToList(),Implementations=entry.Implementations.Select(Implementation).ToList()
        };
    }
    public IEnumerable<int> MemberIds(SourceFile file)
    {
        bool shared=overlay?.Shared(file)==true;
        foreach(int member in file.Members)yield return shared?overlay!.Map(member):member;
    }
    public IEnumerable<object> Members(SourceFile file)
    {
        foreach(int id in MemberIds(file))
        {
            var s=Symbols[id];
            yield return new {declaration=s.Id==id?s.Declaration:s.Declaration with {Id=id},
                count=s.Usages.Count,implementations=s.Implementations.Count};
        }
    }
    public Piece[][] Tokens(SourceFile file)
    {
        if(overlay?.Shared(file)!=true)return file.Tokens;
        return file.Tokens.Select(row=>row?.Select(p=>p.Id is int old?p with {Id=overlay.Map(old)}:p).ToArray()!).ToArray();
    }
}
