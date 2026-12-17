using System.Text;
using System.IO.Compression;
using System.Text.Json;

// A snapshot is an ordered stream, not a JSON copy of the API responses.
// Stable file/line coordinates let every graph edge reuse its source text.
sealed partial class CodeIndex
{
    private static readonly string[] Styles = ["", "kw", "num", "str", "type", "method", "field", "prop", "param", "comment"];

    public void WriteSnapshot(Stream destination, string key)
    {
        using var pack = new BrotliStream(destination, CompressionLevel.Fastest,leaveOpen:true);
        using var w = new BinaryWriter(new BufferedStream(pack,128*1024), Encoding.UTF8);
        w.Write(key);
        w.Write(Sha);
        w.Write(Indexed.UtcTicks);
        w.Write(Seconds);
        w.Write(Skipped);
        w.Write(Errors);
        w.Write(References);
        w.Write(JsonSerializer.Serialize(Diagnostics));
        w.Write(JsonSerializer.Serialize(assemblyErrors));
        w.Write(implementationOrigins.Count);
        foreach (var (keyPair,origin) in implementationOrigins)
        {
            w.Write(keyPair.Symbol);
            w.Write(keyPair.Edge);
            w.Write(origin);
        }

        var fileIds = new Dictionary<string,int>(files.Count);
        w.Write(files.Count);
        foreach (var file in files)
        {
            fileIds.Add(file.Path,fileIds.Count);
            w.Write(file.Path);
            w.Write(file.Lines.Length);
            for (int i=0; i<file.Lines.Length; i++)
            {
                w.Write(file.Lines[i]);
                var row = file.Tokens[i];
                w.Write7BitEncodedInt(row == null ? 0 : row.Length + 1);
                if (row == null) continue;
                foreach (var t in row)
                {
                    w.Write7BitEncodedInt(t.Start);
                    w.Write7BitEncodedInt(t.Length);
                    int style = Array.IndexOf(Styles,t.Style);
                    if (style < 0) throw new InvalidDataException("Unknown token style");
                    w.Write((byte)(style | (t.Declaration ? 128 : 0)));
                    w.Write7BitEncodedInt((t.Id ?? -1) + 1);
                }
            }
            w.Write(file.Members.Count);
            foreach (int id in file.Members) w.Write7BitEncodedInt(id);
        }

        void HitData(Hit hit)
        {
            w.Write7BitEncodedInt(fileIds[hit.File]);
            w.Write7BitEncodedInt(hit.Line);
            w.Write7BitEncodedInt(hit.Column);
            w.Write7BitEncodedInt(hit.Length);
            w.Write7BitEncodedInt((hit.Id ?? -1)+1);
            w.Write(hit.Label);
            w.Write(hit.Kind);
        }
        void Edges(List<Hit> edges)
        {
            w.Write7BitEncodedInt(edges.Count);
            foreach (var hit in edges) HitData(hit);
        }
        w.Write(Symbols.Count);
        foreach (var s in Symbols)
        {
            w.Write(s.Name);
            HitData(s.Declaration);
            Edges(s.Usages);
            Edges(s.Implementations);
            Edges(s.Calls);
        }
        w.Write(grams.Count);
        foreach (var (gram,ids) in grams)
        {
            w.Write(gram);
            w.Write7BitEncodedInt(ids.Count);
            int last=0;
            foreach (var id in ids)
            {
                w.Write7BitEncodedInt(id-last);
                last=id;
            }
        }
    }

    public static CodeIndex ReadSnapshot(Stream source, string key, string sha, GitSource git)
    {
        using var pack = new BrotliStream(source,CompressionMode.Decompress,leaveOpen:true);
        using var r = new BinaryReader(new BufferedStream(pack,128*1024),Encoding.UTF8);
        if (r.ReadString()!=key || r.ReadString()!=sha) throw new InvalidDataException("Snapshot key mismatch");
        var index = new CodeIndex(sha)
        {
            Indexed=new DateTimeOffset(r.ReadInt64(),TimeSpan.Zero),
            Seconds=r.ReadDouble(), Skipped=r.ReadInt32(), Errors=r.ReadInt32(),
            References=r.ReadInt64(), Diagnostics=JsonSerializer.Deserialize<ErrorGroup[]>(r.ReadString())!,
            History=git.History(sha)
        };
        foreach (var (name,groups) in JsonSerializer.Deserialize<Dictionary<string,ErrorGroup[]>>(r.ReadString())!)
            index.assemblyErrors.Add(name,groups);
        int origins=r.ReadInt32();
        for (int i=0;i<origins;i++)
            index.implementationOrigins.Add((r.ReadInt32(),r.ReadInt32()),r.ReadString());
        int fileCount=r.ReadInt32();
        for (int n=0; n<fileCount; n++)
        {
            string path=r.ReadString();
            var file=new SourceFile(path,new string[r.ReadInt32()]);
            for (int i=0; i<file.Lines.Length; i++)
            {
                file.Lines[i]=r.ReadString();
                int count=r.Read7BitEncodedInt()-1;
                if (count<0) continue;
                var row=file.Tokens[i]=count==0 ? [] : new Piece[count];
                for (int j=0; j<count; j++)
                {
                    int start=r.Read7BitEncodedInt(), length=r.Read7BitEncodedInt();
                    int style=r.ReadByte(), id=r.Read7BitEncodedInt()-1;
                    row[j]=new(start,length,Styles[style & 127],id<0 ? null : id,(style & 128)!=0);
                }
            }
            int members=r.ReadInt32();
            for (int j=0; j<members; j++) file.Members.Add(r.Read7BitEncodedInt());
            index.files.Add(file);
            index.Files.Add(path,file);
            index.LineCount+=file.Lines.Length;
        }

        var kinds = new Dictionary<string,string>();
        Hit ReadHit()
        {
            var file=index.files[r.Read7BitEncodedInt()];
            int line=r.Read7BitEncodedInt(), column=r.Read7BitEncodedInt();
            int length=r.Read7BitEncodedInt(), id=r.Read7BitEncodedInt()-1;
            string label=r.ReadString(), kind=r.ReadString();
            if (!kinds.TryGetValue(kind,out var shared)) kinds[kind]=shared=kind;
            return new(file.Path,line,column,file.Lines[line-1],label,shared,id<0?null:id,length);
        }
        void ReadEdges(List<Hit> dest)
        {
            int count=r.Read7BitEncodedInt();
            dest.EnsureCapacity(count);
            for (int j=0; j<count; j++) dest.Add(ReadHit());
        }
        int symbols=r.ReadInt32();
        for (int id=0; id<symbols; id++)
        {
            string name=r.ReadString();
            var d=ReadHit();
            var entry=new SymbolEntry(id,name,d.Kind,d.Label,d);
            ReadEdges(entry.Usages);
            ReadEdges(entry.Implementations);
            ReadEdges(entry.Calls);
            index.Symbols.Add(entry);
        }

        int gramCount=r.ReadInt32();
        for (int i=0; i<gramCount; i++)
        {
            long gram=r.ReadInt64();
            int count=r.Read7BitEncodedInt(), id=0;
            var ids=new List<int>(count);
            for (int j=0; j<count; j++) ids.Add(id+=r.Read7BitEncodedInt());
            index.grams.Add(gram,ids);
        }
        return index;
    }
}
