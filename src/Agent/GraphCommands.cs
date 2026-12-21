using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using System.Text.Json;

sealed partial record AgentQuery
{
    // Declarations are emitted in file order. Retain at most one tree for this
    // lookup, even if the same method name occurs in thousands of files.
    sealed class QualifiedMatch(CodeIndex index,string value,int separator)
    {
        readonly string suffix="."+value;
        readonly string owner=value[(value.LastIndexOf('.',separator-1)+1)..separator];
        string? path;
        SyntaxTree? tree;

        public bool Matches(SymbolEntry symbol)
        {
            var hit=symbol.Declaration;
            if(path!=hit.File){
                path=hit.File;
                var lines=index.Files[path].Lines;
                // Escaped identifiers and Unicode formatting characters can
                // differ from ValueText. Let Roslyn decide in those files.
                tree=lines.Any(line=>line.Contains(owner,StringComparison.Ordinal) ||
                    line.Contains('\\') || !System.Text.Ascii.IsValid(line))
                    ? CSharpSyntaxTree.ParseText(string.Join('\n',lines),index.Unity?.ParseOptions(path)) : null;
            }
            if(tree==null)return false;
            var position=tree.GetText().Lines[hit.Line-1].Start+hit.Column-1;
            var node=tree.GetRoot().FindToken(position).Parent;
            var owners=node?.AncestorsAndSelf().Reverse().Select(n=>n switch {
                BaseNamespaceDeclarationSyntax ns=>ns.Name.ToString(),
                BaseTypeDeclarationSyntax type when type.Identifier.SpanStart!=position=>type.Identifier.ValueText,
                _=>null}).OfType<string>()??[];
            return ("."+string.Join(".",owners.Append(symbol.Name))).EndsWith(suffix,StringComparison.Ordinal);
        }
    }

    object Edge(SymbolEntry from,SymbolEntry to,Hit site,int depth)
    {
        if(Compact)return new {depth,from=from.Name,to=to.Name,site.File,site.Line,site.Column};
        return new {depth,from=Brief(from),to=Brief(to),site=Location(site)};
    }

    object Impact(CodeIndex index,SymbolEntry symbol,CodeIndex? basis)
    {
        var references=symbol.Usages.Concat(symbol.Implementations).ToArray();
        var files=references.Select(h=>h.File).Distinct().Order(StringComparer.Ordinal).ToList();
        var owners=files.Select(f=>index.Unity?.Owner(f)).OfType<string>().Distinct().Order(StringComparer.Ordinal).ToList();
        var dispatch=new Dispatch();
        var warnings=new HashSet<string>();
        dispatch.Expand(index,[(symbol.Id,0)],"current",Depth,m=>warnings.Add(m));
        var coverage=Coverage(index,basis,m=>warnings.Add(m));
        AgentMetrics.Impact(dispatch.Contracts.Count,dispatch.Consumers.Count,warnings.Count,dispatch.Truncated);
        return new {symbol=Brief(symbol),assembly=index.Unity?.Owner(symbol.Declaration.File),
            coverage,warnings=Page(warnings),contracts=Page(dispatch.Contracts),possibleConsumers=Page(dispatch.Consumers),
            possibleFiles=Page(dispatch.Files),dispatch.Truncated,
            directFiles=files.Count,assemblies=Page(owners),files=Page(files),
            implementations=Page(symbol.Implementations.Select(Location)),
            usages=Page(symbol.Usages.Select(Location)),callers=Page(Trace(index,symbol)),depth=Depth};
    }

    // First visit wins: the predecessor chain is a shortest path in the static graph.
    object ShortestPath(CodeIndex data,SymbolEntry start,SymbolEntry end)
    {
        var previous=new Dictionary<int,(int Parent,Hit Site)>();
        var queue=new Queue<(int Id,int Distance)>();
        queue.Enqueue((start.Id,0));
        while(queue.TryDequeue(out var next)){
            if(next.Id==end.Id)break;
            if(next.Distance==Depth)continue;
            foreach(var hit in data.Symbol(next.Id).Calls){
                if(hit.Id is not int id||id==start.Id||!previous.TryAdd(id,(next.Id,hit)))continue;
                if(id==end.Id){queue.Clear();break;}
                if(previous.Count>=5000)throw new ArgumentException("Trace exceeded 5,000 symbols. Reduce --depth.");
                queue.Enqueue((id,next.Distance+1));
            }
        }
        var path=new List<(int From,int To,Hit Site)>();
        for(int id=end.Id;previous.TryGetValue(id,out var edge);id=edge.Parent)
            path.Add((edge.Parent,id,edge.Site));
        path.Reverse();
        return new {found=start.Id==end.Id||path.Count!=0,depthLimit=Depth,from=Brief(start),to=Brief(end),
            path=path.Select((e,i)=>Edge(data.Symbols[e.From],data.Symbols[e.To],e.Site,i+1))};
    }

    object Context(CodeIndex data,SymbolEntry symbol)
    {
        var hit=symbol.Declaration;
        var file=data.Files[hit.File];
        var parse=data.Unity?.ParseOptions(file.Path);
        var root=CSharpSyntaxTree.ParseText(string.Join('\n',file.Lines),parse).GetRoot();
        var line=root.SyntaxTree.GetText().Lines[hit.Line-1];
        var node=root.FindToken(line.Start+hit.Column-1).Parent;
        var owner=node?.AncestorsAndSelf().OfType<BaseTypeDeclarationSyntax>().FirstOrDefault();
        var span=owner?.GetLocation().GetLineSpan();
        bool IsMember(SymbolEntry s)=>span is {} range&&s.Id!=symbol.Id&&s.Declaration.Line>range.StartLinePosition.Line&&
            s.Declaration.Line<=range.EndLinePosition.Line+1;
        IEnumerable<object> Sections(){
            if(owner!=null)yield return new {kind="type",name=owner.Identifier.Text,bases=Clip(owner.BaseList?.ToString())};
            var assembly=data.Unity?.Owner(file.Path);
            if(assembly!=null)yield return new {kind="assembly",name=assembly};
            yield return new {kind="source",file=file.Path,firstLine=Math.Max(1,hit.Line-1),
                lines=file.Lines.Skip(Math.Max(0,hit.Line-2)).Take(5).Select(Clip)};
            var groups=new IEnumerable<object>[]{
                data.MemberIds(file).Select(id=>data.Symbols[id]).Where(IsMember).Select(s=>(object)new {kind="member",symbol=Brief(s)}),
                symbol.Implementations.Select(h=>(object)new {kind="implementation",site=Location(h)}),
                Neighbors(data,symbol,true).DistinctBy(x=>x.Item1.Id).Select(x=>(object)new {kind="calls",symbol=Brief(x.Item1),line=x.Item2.Line}),
                Neighbors(data,symbol,false).DistinctBy(x=>x.Item1.Id).Select(x=>(object)new {kind="caller",symbol=Brief(x.Item1),line=x.Item2.Line}),
                symbol.Usages.Select(h=>(object)new {kind="usage",site=Location(h)})
            };
            // Interleave categories so long types cannot crowd out callers.
            var rows=groups.Select(g=>g.Take(Limit+1).ToArray()).ToArray();
            for(int i=0;i<=Limit;i++)
                foreach(var row in rows)if(i<row.Length)yield return row[i];
        }
        var items=new List<object>();
        object Pack(bool truncated)=>new {symbol=Brief(symbol),budget=Budget,truncated,items};
        // A deterministic UTF-8 byte envelope, independent of any particular model tokenizer.
        int remaining=Budget*4-JsonSerializer.SerializeToUtf8Bytes(Pack(false),JsonSerializerOptions.Web).Length;
        if(remaining<0)throw new ArgumentException("Increase --budget to fit the symbol.");
        bool trimmed=false;
        foreach(var item in Sections()){
            int size=JsonSerializer.SerializeToUtf8Bytes(item,JsonSerializerOptions.Web).Length+1;
            if(size>remaining){trimmed=true;continue;}
            if(items.Count==Limit){trimmed=true;break;}
            items.Add(item);
            remaining-=size;
        }
        return Pack(trimmed);
    }
}
