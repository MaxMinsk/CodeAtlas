using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using System.Text.Json;

sealed partial record AgentQuery
{
    static string Qualified(CodeIndex index,SymbolEntry symbol)
    {
        var hit=symbol.Declaration;
        var tree=CSharpSyntaxTree.ParseText(string.Join('\n',index.Files[hit.File].Lines),index.Unity?.ParseOptions(hit.File));
        var position=tree.GetText().Lines[hit.Line-1].Start+hit.Column-1;
        var node=tree.GetRoot().FindToken(position).Parent;
        var owners=node?.AncestorsAndSelf().Reverse().Select(n=>n switch {
            BaseNamespaceDeclarationSyntax ns=>ns.Name.ToString(),
            BaseTypeDeclarationSyntax type when type.Identifier.SpanStart!=position=>type.Identifier.ValueText,
            _=>null}).OfType<string>()??[];
        return "."+string.Join(".",owners.Append(symbol.Name));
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

    object ChangedSymbols(CodeIndex before,CodeIndex after,IEnumerable<string> changes,Options options)
    {
        var paths=changes.Where(options.Accepts).Where(p=>File==null||p==File).Order(StringComparer.Ordinal).ToArray();
        IEnumerable<object> Rows(){
            var fallback=new CSharpParseOptions(preprocessorSymbols:options.Defines);
            foreach(var path in paths){
                before.Files.TryGetValue(path,out var left);
                after.Files.TryGetValue(path,out var right);
                if(left==null&&right==null||left==null&&before.Tree?.ContainsKey(path)==true||right==null&&after.Tree?.ContainsKey(path)==true){
                    yield return new {file=path,kind="unavailable"};continue;
                }
                var parse=after.Unity?.ParseOptions(path)??before.Unity?.ParseOptions(path)??fallback;
                var comparison=SemanticComparer.Compare(path,left?.Lines??[],right?.Lines??[],parse,default);
                var assembly=(right==null?before:after).Unity?.Owner(path);
                if(!comparison.Parsed){
                    yield return new {file=path,assembly,kind="unparsed"};continue;
                }
                bool emitted=false;
                foreach(var m in comparison.Members.Where(m=>m.Kind!="unchanged"||m.Moved)){
                    emitted=true;
                    yield return new {file=path,assembly,m.Name,m.Kind,m.Moved,m.OldStart,m.OldEnd,m.NewStart,m.NewEnd};
                }
                var a=Types(left,parse);
                var b=Types(right,parse);
                foreach(var key in a.Keys.Union(b.Keys)){
                    var old=a.GetValueOrDefault(key);
                    var next=b.GetValueOrDefault(key);
                    if(old.Signature==next.Signature)continue;
                    emitted=true;
                    yield return new {file=path,assembly,name=key,kind=old.Signature==null?"added":next.Signature==null?"removed":"modified",
                        oldStart=old.Line,newStart=next.Line};
                }
                if(!emitted&&comparison.Kind!="unchanged")yield return new {file=path,assembly,comparison.Kind};
            }
        }
        return new {baseSha=before.Sha,files=paths.Length,symbols=Page(Rows())};
    }

    static Dictionary<string,(string Signature,int Line,BaseTypeDeclarationSyntax Node)> Types(SourceFile? file,CSharpParseOptions parse)
    {
        var result=new Dictionary<string,(string,int,BaseTypeDeclarationSyntax)>();
        if(file==null)return result;
        var root=CSharpSyntaxTree.ParseText(string.Join('\n',file.Lines),parse,file.Path).GetRoot();
        foreach(var type in root.DescendantNodes().OfType<BaseTypeDeclarationSyntax>()){
            var name=string.Join(".",type.AncestorsAndSelf().Reverse().Select(n=>n switch {
                BaseNamespaceDeclarationSyntax ns=>ns.Name.ToString(),
                BaseTypeDeclarationSyntax t=>t.Identifier.Text+(t as TypeDeclarationSyntax)?.TypeParameterList?.ToString(),
                _=>null}).OfType<string>());
            var header=string.Join(" ",type.DescendantTokens().TakeWhile(t=>t!=type.OpenBraceToken).Select(t=>t.Text));
            result[name]=(header,type.Identifier.GetLocation().GetLineSpan().StartLinePosition.Line+1,type);
        }
        return result;
    }
}
