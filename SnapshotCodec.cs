using System.Text;
using System.IO.Compression;
using System.Text.Json;

// A snapshot is an ordered stream, not a JSON copy of the API responses.
// Stable file/line coordinates let every graph edge reuse its source text.
sealed partial class CodeIndex
{
    private static readonly string[] Styles = ["", "kw", "num", "str", "type", "method", "field", "prop", "param", "comment"];

    public void WriteSnapshot(Stream destination, string key, CodeIndex? parent=null)
    {
        using var pack = new BrotliStream(destination, CompressionLevel.Fastest,leaveOpen:true);
        using var w = new BinaryWriter(new BufferedStream(pack,128*1024), Encoding.UTF8);
        w.Write(key);
        w.Write(Sha);
        var delta=parent==null ? null : ReviewDelta.Prepare(parent,this);
        delta?.Write(w);
        w.Write(Indexed.UtcTicks);
        w.Write(Seconds);
        w.Write(Skipped);
        w.Write(Errors);
        w.Write(References);
        void WriteMetadata<T>(T value,T? original)
        {
            string json=JsonSerializer.Serialize(value);
            w.Write(delta!=null && json==JsonSerializer.Serialize(original) ? "" : json);
        }
        WriteMetadata(Diagnostics,parent?.Diagnostics);
        WriteMetadata(assemblyErrors,parent?.assemblyErrors);
        w.Write(implementationOrigins.Count);
        foreach (var (keyPair,origin) in implementationOrigins)
        {
            w.Write(keyPair.Symbol);
            w.Write(keyPair.Edge);
            w.Write(origin);
        }

        var fileIds = new Dictionary<string,int>(files.Count);
        var hintStrings = new Dictionary<string,int>(StringComparer.Ordinal);
        void WriteHintString(string? text)
        {
            if (text==null) { w.Write7BitEncodedInt(0); return; }
            if (hintStrings.TryGetValue(text,out var id)) { w.Write7BitEncodedInt(id); return; }
            hintStrings.Add(text,hintStrings.Count+2);
            w.Write7BitEncodedInt(1);
            w.Write(text);
        }
        w.Write(files.Count);
        for (int index=0;index<files.Count;index++)
        {
            var file=files[index];
            fileIds.Add(file.Path,index);
            if (delta!=null)
            {
                int old=delta.FileMatch(file,out var mapped);
                // Encode equal consecutive file positions as the same byte even
                // when a preceding file was inserted or removed.
                int offset=old-index;
                w.Write7BitEncodedInt(old<0 ? 0 : 1+((offset<<1)^(offset>>31)));
                if (old>=0)
                {
                    files[index]=Files[file.Path]=mapped!;
                    continue;
                }
                bool sameText=parent!.Files.TryGetValue(file.Path,out var source) &&
                    (ReferenceEquals(source.Lines,file.Lines)||source.Lines.SequenceEqual(file.Lines));
                w.Write(sameText);
                WriteFile(file,sameText);
            }
            else WriteFile(file,false);
        }
        void WriteFile(SourceFile file,bool sameText)
        {
            w.Write(file.Path);
            w.Write7BitEncodedInt(file.Hints.Length);
            foreach (var hint in file.Hints)
            {
                WriteHintString(hint.Type);
                WriteHintString(hint.Signature);
            }
            w.Write(file.Lines.Length);
            for (int i=0; i<file.Lines.Length; i++)
            {
                if (!sameText) w.Write(file.Lines[i]);
                var row = file.Tokens[i];
                w.Write7BitEncodedInt(row == null ? 0 : row.Length + 1);
                if (row == null) continue;
                foreach (var t in row)
                {
                    w.Write7BitEncodedInt(t.Start);
                    w.Write7BitEncodedInt(t.Length);
                    int style = Array.IndexOf(Styles,t.Style);
                    if (style < 0) throw new InvalidDataException("Unknown token style");
                    w.Write((byte)(style | (t.Declaration ? 128 : 0) | (t.Hint!=0 ? 64 : 0)));
                    w.Write7BitEncodedInt((t.Id ?? -1) + 1);
                    if (t.Hint!=0) w.Write7BitEncodedInt(t.Hint);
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
        for (int id=0;id<Symbols.Count;id++)
        {
            var s=Symbols[id];
            if (delta!=null)
            {
                bool copy=delta.SymbolMatch(s,out var mapped);
                w.Write(copy);
                if (copy)
                {
                    Symbols[id]=mapped!;
                    continue;
                }
            }
            w.Write(s.Name);
            HitData(s.Declaration);
            Edges(s.Usages);
            Edges(s.Implementations);
            Edges(s.Calls);
        }
        if (delta!=null) return;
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

    public static CodeIndex ReadSnapshot(Stream source, string key, string sha, GitSource git,CodeIndex? parent=null)
    {
        using var pack = new BrotliStream(source,CompressionMode.Decompress,leaveOpen:true);
        using var r = new BinaryReader(new BufferedStream(pack,128*1024),Encoding.UTF8);
        if (r.ReadString()!=key || r.ReadString()!=sha) throw new InvalidDataException("Snapshot key mismatch");
        var delta=parent==null ? null : ReviewDelta.Read(r,parent);
        var index = new CodeIndex(sha)
        {
            overlay=delta?.Graph,
            Indexed=new DateTimeOffset(r.ReadInt64(),TimeSpan.Zero),
            Seconds=r.ReadDouble(), Skipped=r.ReadInt32(), Errors=r.ReadInt32(),
            References=r.ReadInt64(),
            History=git.History(sha)
        };
        string diagnostics=r.ReadString(), errors=r.ReadString();
        index.Diagnostics=diagnostics.Length>0 ? JsonSerializer.Deserialize<ErrorGroup[]>(diagnostics)! : parent!.Diagnostics;
        var groupsByName=errors.Length>0 ? JsonSerializer.Deserialize<Dictionary<string,ErrorGroup[]>>(errors)! : parent!.assemblyErrors;
        foreach (var (name,groups) in groupsByName) index.assemblyErrors.Add(name,groups);
        int origins=r.ReadInt32();
        for (int i=0;i<origins;i++)
            index.implementationOrigins.Add((r.ReadInt32(),r.ReadInt32()),r.ReadString());
        HashSet<string> changed=new(StringComparer.Ordinal);
        List<string> hintStrings=[];
        string? ReadHintString()
        {
            int id=r.Read7BitEncodedInt();
            if (id==0) return null;
            if (id<0 || id>1 && id-2>=hintStrings.Count)
                throw new InvalidDataException("Invalid type hint string reference.");
            if (id>1) return hintStrings[id-2];
            var text=r.ReadString();
            hintStrings.Add(text);
            return text;
        }
        int fileCount=r.ReadInt32();
        for (int n=0; n<fileCount; n++)
        {
            int code=delta==null ? 0 : r.Read7BitEncodedInt();
            if (code!=0)
            {
                int relative=code-1;
                int old=n+((relative>>1)^-(relative&1));
                index.AddFile(delta!.File(old) ?? throw new InvalidDataException("Missing base file"),false);
                continue;
            }
            bool sameText=delta!=null && r.ReadBoolean();
            string path=r.ReadString();
            int hintCount=r.Read7BitEncodedInt();
            TypeHint[] hints=hintCount==0 ? [] : new TypeHint[hintCount];
            for(int i=0;i<hints.Length;i++)
                hints[i]=new(ReadHintString() ?? throw new InvalidDataException("Missing hover type"),ReadHintString());
            int lineCount=r.ReadInt32();
            var file=new SourceFile(path,sameText ? parent!.Files[path].Lines : new string[lineCount]) { Hints=hints };
            if (!sameText && delta!=null) changed.Add(path);
            for (int i=0; i<file.Lines.Length; i++)
            {
                if (!sameText) file.Lines[i]=r.ReadString();
                int count=r.Read7BitEncodedInt()-1;
                if (count<0) continue;
                var row=file.Tokens[i]=count==0 ? [] : new Piece[count];
                for (int j=0; j<count; j++)
                {
                    int start=r.Read7BitEncodedInt(), length=r.Read7BitEncodedInt();
                    int style=r.ReadByte(), id=r.Read7BitEncodedInt()-1;
                    int hint=(style & 64)!=0 ? r.Read7BitEncodedInt() : 0;
                    if ((uint)hint>hints.Length) throw new InvalidDataException("Unknown hover type");
                    row[j]=new(start,length,Styles[style & 63],id<0 ? null : id,(style & 128)!=0,hint);
                }
            }
            int members=r.ReadInt32();
            for (int j=0; j<members; j++) file.Members.Add(r.Read7BitEncodedInt());
            index.AddFile(file,false);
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
            if (delta!=null && r.ReadBoolean())
            {
                index.Symbols.Add(delta.Symbol(id) ?? throw new InvalidDataException("Missing base declaration"));
                continue;
            }
            string name=r.ReadString();
            var d=ReadHit();
            var entry=new SymbolEntry(id,name,d.Kind,d.Label,d);
            ReadEdges(entry.Usages);
            ReadEdges(entry.Implementations);
            ReadEdges(entry.Calls);
            index.Symbols.Add(entry);
        }

        if (delta!=null)
        {
            index.UpdateTextIndex(parent!,changed);
            return index;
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
