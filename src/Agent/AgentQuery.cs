// Shared by one-shot commands and the already running project. IDs belong to
// one index only. Prefer a file and source position when saving a location.
sealed partial record AgentQuery(string Command,string? Value=null,string? File=null,int? Line=null,int? Column=null,
    int Limit=20,int Offset=0,string Scope="symbols",int Depth=1,bool Local=false,string? Destination=null,
    string? ToFile=null,int? ToLine=null,int? ToColumn=null,int Budget=4000,bool Compact=false,
    string? Snapshot=null,bool Normalized=false)
{
    public static readonly string[] Names=["index","search","outline","snippet","definition","usages","implementations","calls","callers","assemblies",
        "impact","trace","context","changed-symbols","impact-changes","check","diagnostics"];
    public static object Summary(CodeIndex data)=>new {files=data.Files.Count,symbols=data.Symbols.Count,
        references=data.References,errors=data.Errors,skipped=data.Skipped,assemblies=data.Unity?.Summary.Assemblies,
        data.DocumentsOnly,data.Indexed};

    static string Clip(string? s)=>s is {Length:>320}?s[..320]+"…":s??"";
    static object Location(Hit h)=>new {h.File,h.Line,h.Column,h.Kind,label=Clip(h.Label),text=Clip(h.Text.Trim())};
    static object Brief(SymbolEntry s)=>new {s.Name,s.Kind,signature=Clip(s.Signature),file=s.Declaration.File,
        line=s.Declaration.Line,column=s.Declaration.Column,usages=s.Usages.Count};
    object Page<T>(IEnumerable<T> records,object? symbol=null)
    {
        var page=records.Skip(Offset).Take(Limit+1).ToArray();
        return new {symbol,items=page.Take(Limit),nextOffset=page.Length>Limit?(int?)(Offset+Limit):null};
    }
    public object Run(CodeIndex data,CodeIndex? basis=null,IEnumerable<string>? changes=null,Options? options=null)
    {
        using var measurement=AgentMetrics.Measure(AgentMetrics.Stage.Graph);
        AgentMetrics.Profile(data.Unity);
        if(Limit is <1 or >100 || Offset is <0 or >1000000 || Depth<1 || Depth>(Command=="trace"?12:4) ||
            Line is <=0 || Column is <=0 || ToLine is <=0 || ToColumn is <=0 || Budget is <256 or >16000)
            throw new ArgumentException("Invalid limit, offset, depth, position or budget.");
        if(Command is "changed-symbols" or "impact-changes" or "check"){
            if(basis==null||changes==null||options==null)throw new ArgumentException("Select a baseline for the comparison.");
            if(Command!="changed-symbols")return ChangedImpact(basis,data,changes,options);
            return ChangedSymbols(basis,data,changes,options);
        }
        if(Command=="index")return Summary(data);
        if(Command=="diagnostics")return Diagnostics(data,basis);
        if(Command=="assemblies")
        {
            if(data.Unity==null)throw new ArgumentException("This index has no Unity assembly graph.");
            var results=data.Unity.AgentAssemblies(Value);
            if(Value!=null&&!results.Any())throw new ArgumentException("Unknown indexed assembly.");
            return Page(results);
        }
        if(Command=="search")
        {
            if(string.IsNullOrWhiteSpace(Value)||Scope is not ("symbols" or "files" or "text" or "all"))
                throw new ArgumentException("Supply a search term and a scope of symbols, files, text or all.");
            return Page(data.Search(Value,Scope).Where(hit=>File==null||hit.File==File).Select(Location));
        }
        var file=File==null?null:data.Files.GetValueOrDefault(File);
        if(File!=null&&file==null)throw new ArgumentException("File is absent from this revision or excluded from the index.");
        if(Command is "outline" or "snippet")
        {
            if(file==null)throw new ArgumentException("Supply the path of an indexed file.");
            if(Command=="outline")return Page(data.MemberIds(file).Select(id=>Brief(data.Symbol(id))));
            int first=Line??1;
            if(first>file.Lines.Length)throw new ArgumentException("Line outside file.");
            return Page(file.Lines.Skip(first-1).Select((text,i)=>new {line=first+i,text=Clip(text)}));
        }
        if(!Names.Contains(Command))throw new ArgumentException("Unknown query.");
        var symbol=Resolve(data);
        var source=Brief(symbol);
        return Command switch {
            "definition"=>source,
            "usages"=>Page(symbol.Usages.Select(Location),source),
            "implementations"=>Page(symbol.Implementations.Select(Location),source),
            "calls" or "callers"=>Page(Trace(data,symbol),source),
            "impact"=>Impact(data,symbol,basis),
            "trace"=>ShortestPath(data,symbol,(this with {File=ToFile,Line=ToLine,Column=ToColumn,Value=Destination}).Resolve(data)),
            "context"=>Context(data,symbol),
            _=>throw new ArgumentException("Unknown query.")
        };
    }

    SymbolEntry Resolve(CodeIndex data)
    {
        var file=File==null?null:data.Files.GetValueOrDefault(File);
        if(File!=null&&file==null)throw new ArgumentException("File is absent from this index.");
        if(file!=null&&Line is int row&&Column is int col)
        {
            if(row>file.Lines.Length)throw new ArgumentException("Line outside file.");
            var piece=data.Tokens(file)[row-1]?.FirstOrDefault(p=>p.Start<=col-1&&p.Start+p.Length>=col);
            if(piece?.Id is not int id)throw new ArgumentException("No indexed symbol at this position.");
            return data.Symbol(id);
        }
        else
        {
            if(string.IsNullOrWhiteSpace(Value)&&!(file!=null&&Line!=null))
                throw new ArgumentException("Supply a symbol name or --file and --line (optionally --column).");
            var qualifier=Value?.LastIndexOf('.')??-1;
            string? member=qualifier>0?Value![(qualifier+1)..]:null;
            var qualified=member==null?null:new QualifiedMatch(data,Value!,qualifier);
            var candidates=Enumerable.Range(0,data.Symbols.Count).Where(id=>{
                var s=data.Symbols[id];
                if(File!=null&&s.Declaration.File!=File||Line!=null&&s.Declaration.Line!=Line)return false;
                return Value==null||s.Name==Value||s.Signature==Value||
                    (member==s.Name&&qualified!.Matches(s));
            }).Take(Offset+Limit+1).ToArray();
            if(candidates.Length==0)throw new ArgumentException("No matching symbol. Use search or specify a source position.");
            if(candidates.Length>1)throw new Ambiguous(candidates.Skip(Offset).Take(Limit).Select(id=>Brief(data.Symbols[id])).ToArray(),
                candidates.Length>Offset+Limit?Offset+Limit:null);
            return data.Symbol(candidates[0]);
        }
    }

    // The index stores outgoing method references. For the reverse direction
    // inspect just the source files containing references to this target.
    IEnumerable<object> Trace(CodeIndex data,SymbolEntry start)
    {
        var seen=new HashSet<int>{start.Id};
        var queue=new Queue<(SymbolEntry Symbol,int Distance)>();
        queue.Enqueue((start,0));
        while(queue.TryDequeue(out var current))
        {
            if(current.Distance>=Depth)continue;
            var from=current.Symbol;
            foreach(var (next,site) in Neighbors(data,from,Command=="calls"))
            {
                if(!seen.Add(next.Id))continue;
                if(seen.Count>5000)throw new ArgumentException("Graph traversal exceeded 5,000 symbols. Narrow the query.");
                var (caller,callee)=Command=="calls"?(from,next):(next,from);
                yield return Edge(caller,callee,site,current.Distance+1);
                if(current.Distance+1<Depth)queue.Enqueue((next,current.Distance+1));
            }
        }
    }
    static IEnumerable<(SymbolEntry,Hit)> Neighbors(CodeIndex data,SymbolEntry symbol,bool outgoing)
    {
        if(outgoing)
        {
            foreach(var edge in symbol.Calls)
                if(edge.Id is int id)yield return (data.Symbol(id),edge);
            yield break;
        }
        foreach(var path in symbol.Usages.Select(h=>h.File).Distinct())
        {
            if(!data.Files.TryGetValue(path,out var source))continue;
            foreach(int id in data.MemberIds(source))
            {
                var caller=data.Symbol(id);
                foreach(var hit in caller.Calls)
                    if(hit.Id==symbol.Id&&hit.File==path){yield return (caller,hit);break;}
            }
        }
    }
    public sealed class Ambiguous(object[] matches,int? nextOffset=null):ArgumentException("Ambiguous symbol. Specify --file, --line or --column.")
    {
        public object[] Matches=>matches;
        public int? NextOffset=>nextOffset;
    }
}
