using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

sealed partial record AgentQuery
{
    // Keep positions in their own snapshot. In particular, a removed API has no
    // destination token and cannot be looked up by name in the replacement.
    sealed record Affected(string File,int Line,int Column,string Name,string Kind,string Signature,
        string? Assembly,string Revision,int Depth,string? Change);

    object ChangedImpact(CodeIndex before,CodeIndex after,IEnumerable<string> changes,Options options)
    {
        var inputs=changes as IReadOnlyCollection<string>??changes.ToArray();
        var paths=ChangePaths(inputs,options);
        var page=Command=="check"?new ChangePage(Offset,Limit):null;
        var previousSignatures=new Dictionary<Affected,Affected>();
        var roots=new List<Affected>();
        var warnings=new HashSet<string>();
        if(page!=null){
            if(inputs.Any(CodeIndex.Configuration))
                warnings.Add("Compilation inputs changed. Check assembly dependencies and diagnostics for effects beyond edited C# declarations.");
            if(File!=null&&paths.Length==0)warnings.Add("No changed C# source matched the requested file.");
        }
        var files=new SortedSet<string>(StringComparer.Ordinal);
        var assemblies=new SortedSet<string>(StringComparer.Ordinal);
        var callers=new List<Affected>();
        var tests=new List<Affected>();
        var dispatch=new Dispatch();
        var targets=new List<(CodeIndex Index,int Id)>();
        var fallback=new CSharpParseOptions(preprocessorSymbols:options.Defines);
        var previous=new Dictionary<string,Dictionary<(int,int),int>>();
        var current=new Dictionary<string,Dictionary<(int,int),int>>();
        bool truncated=false;

        Affected Describe(CodeIndex index,SymbolEntry s,int depth,string? change=null){
            var h=s.Declaration;
            return new(h.File,h.Line,h.Column,s.Name,s.Kind,Clip(s.Signature),index.Unity?.Owner(h.File),
                index==after?"current":"base",depth,change);
        }
        void Include(CodeIndex index,string file){
            files.Add(file);
            if(index.Unity?.Owner(file) is {} assembly)assemblies.Add(assembly);
        }
        IEnumerable<SymbolEntry> Declarations(CodeIndex index,MemberDeclarationSyntax? node){
            if(node==null)yield break;
            var path=node.SyntaxTree.FilePath;
            var lookup=index==after?current:previous;
            if(!lookup.TryGetValue(path,out var members)){
                lookup[path]=members=[];
                foreach(int id in index.MemberIds(index.Files[path])){
                    var h=index.Symbols[id].Declaration;
                    if(h.File==path)members[(h.Line,h.Column)]=id;
                }
            }
            // Match identifiers, including overloaded declarations on the same line.
            var tokens=node switch {
                BaseFieldDeclarationSyntax field=>field.Declaration.Variables.Select(v=>v.Identifier),
                BaseTypeDeclarationSyntax type=>[type.Identifier],
                _=>node.ChildTokens()
            };
            foreach(var token in tokens){
                var pos=token.GetLocation().GetLineSpan().StartLinePosition;
                if(members.TryGetValue((pos.Line+1,pos.Character+1),out int id))yield return index.Symbol(id);
                else if(node is BaseTypeDeclarationSyntax){
                    // A partial type may have its canonical declaration in another file.
                    var row=index.Tokens(index.Files[path])[pos.Line];
                    if(row?.FirstOrDefault(p=>p.Start==pos.Character&&p.Declaration).Id is int partialId)
                        yield return index.Symbol(partialId) with {
                            Declaration=index.Symbols[partialId].Declaration with {File=path,Line=pos.Line+1,Column=pos.Character+1}
                        };
                }
            }
        }
        void Changed(MemberDeclarationSyntax? old,MemberDeclarationSyntax? next){
            var left=Declarations(before,old).ToList();
            var right=Declarations(after,next).ToList();
            if(old!=null&&left.Count==0||next!=null&&right.Count==0){
                var missing=next??old!;
                warnings.Add(missing.SyntaxTree.FilePath+":"+(missing.GetLocation().GetLineSpan().StartLinePosition.Line+1)+" · missing declaration");
            }
            foreach(var s in right){
                var prior=left.Find(m=>m.Name==s.Name);
                roots.Add(Describe(after,s,0,prior==null?"added":"modified"));
                targets.Add((after,s.Id));
                if(prior==null)continue;
                left.Remove(prior);
                if(prior.Signature!=s.Signature){
                    targets.Add((before,prior.Id));
                    if(page!=null)previousSignatures[roots[^1]]=Describe(before,prior,0);
                }
            }
            foreach(var s in left){
                roots.Add(Describe(before,s,0,"removed"));
                targets.Add((before,s.Id));
            }
        }

        foreach(var path in paths)ScanFile(before,after,path,fallback,page,Changed,warnings);

        // A single reverse traversal per revision shares the work across all roots.
        var uniqueCallers=new HashSet<(string,string)>();
        var uniqueTests=new HashSet<(string,string)>();
        foreach(var group in targets.GroupBy(t=>t.Index).OrderBy(g=>g.Key==after?0:1)){
            var index=group.Key;
            var seen=new HashSet<int>();
            var queue=new Queue<(int Id,int Distance)>();
            var methods=new Dictionary<string,Dictionary<(int,int),(string Owner,bool Test)>>();
            (string Owner,bool Test) MethodInfo(SymbolEntry s){
                if(s.Kind!="Method")return default;
                var h=s.Declaration;
                if(!methods.TryGetValue(h.File,out var positions)){
                    methods[h.File]=positions=[];
                    var tree=CSharpSyntaxTree.ParseText(string.Join('\n',index.Files[h.File].Lines),
                        index.Unity?.ParseOptions(h.File)??fallback);
                    foreach(var method in tree.GetRoot().DescendantNodes().OfType<MethodDeclarationSyntax>()){
                        var owner=string.Join(".",method.Ancestors().Reverse().Select(n=>n switch{
                            BaseNamespaceDeclarationSyntax ns=>ns.Name.ToString(),
                            BaseTypeDeclarationSyntax t=>t.Identifier.Text,
                            _=>null}).OfType<string>());
                        var pos=method.Identifier.GetLocation().GetLineSpan().StartLinePosition;
                        positions[(pos.Line+1,pos.Character+1)]=(owner,method.AttributeLists.SelectMany(l=>l.Attributes).Any(IsTestAttribute));
                    }
                }
                return positions.GetValueOrDefault((h.Line,h.Column));
            }
            var direct=new List<(int,int)>();
            foreach(var target in group)
                if(seen.Add(target.Id))queue.Enqueue((target.Id,0));
            while(queue.TryDequeue(out var step)){
                direct.Add(step);
                var s=index.Symbol(step.Id);
                var file=s.Declaration.File;
                Include(index,file);
                // Keep distinct containing types even when their short signatures match.
                var method=MethodInfo(s);
                var key=(file,method.Owner+"."+s.Signature);
                if(step.Distance>0&&uniqueCallers.Add(key))callers.Add(Describe(index,s,step.Distance));
                if(method.Test&&uniqueTests.Add(key))tests.Add(Describe(index,s,step.Distance));
                if(step.Distance==0)
                    foreach(var hit in s.Usages.Concat(s.Implementations))Include(index,hit.File);
                if(step.Distance>=Depth)continue;
                foreach(var id in Parents(index,s,m=>warnings.Add(m))){
                    if(seen.Count>=5000){truncated=true;break;}
                    if(seen.Add(id))queue.Enqueue((id,step.Distance+1));
                }
            }
            dispatch.Expand(index,direct,index==after?"current":"base",Depth,m=>warnings.Add(m),s=>MethodInfo(s).Test);
        }
        if(truncated)warnings.Add("Caller traversal limited to 5,000 symbols per revision");
        truncated|=dispatch.Truncated;
        var coverage=Coverage(after,before,m=>warnings.Add(m));
        AgentMetrics.Impact(dispatch.Contracts.Count,dispatch.Consumers.Count,warnings.Count,truncated);
        var merged=Normalized?callers.Concat(tests).Distinct().ToList():[];
        var callerSet=Normalized?callers.ToHashSet():[];
        var testSet=Normalized?tests.ToHashSet():[];
        bool hasMore=page?.More==true || new[]{roots.Count,assemblies.Count,files.Count,warnings.Count,dispatch.Consumers.Count,
            dispatch.Contracts.Count,dispatch.Files.Count,Normalized?merged.Count:Math.Max(callers.Count,tests.Count)}.Max()>Offset+Limit;
        var summary=new {changedFiles=paths.Length,symbols=roots.Count,methods=roots.Count(s=>s.Kind is "Method" or "Constructor"),
            files=files.Count,assemblies=assemblies.Count,callers=callers.Count,tests=tests.Count,warnings=warnings.Count,
            hasMore,possibleConsumers=dispatch.Consumers.Count,contracts=dispatch.Contracts.Count,possibleFiles=dispatch.Files.Count,
            errors=after.Errors,baseErrors=before.Errors,skipped=after.Skipped,truncated};
        object Pack(Affected item)=>Compact?new {item.File,item.Line,item.Column,item.Name,item.Kind,item.Revision,item.Depth,item.Change}:item;
        object Root(Affected item){
            if(page==null)return Pack(item);
            // Even compact checks need both addresses for follow-up queries on overloads.
            if(previousSignatures.TryGetValue(item,out var prior))
                return new {item.File,item.Line,item.Column,item.Name,item.Kind,item.Revision,item.Change,item.Signature,
                    item.Assembly,item.Depth,oldSignature=prior.Signature,oldLine=prior.Line,oldColumn=prior.Column};
            if(Compact&&item.Change!="removed"&&item.Change!="added")return Pack(item);
            return item;
        }
        var report=new {baseSha=before.Sha,depth=Depth,summary,coverage,symbols=Page(roots.Select(Root)),
            tests=Normalized?null:Page(tests.Select(Pack)),callers=Normalized?null:Page(callers.Select(Pack)),
            members=Normalized?Page(merged.Select((item,id)=>new {id,caller=callerSet.Contains(item),test=testSet.Contains(item),symbol=Pack(item)})):null,
            possibleConsumers=Page(dispatch.Consumers),contracts=Page(dispatch.Contracts),possibleFiles=Page(dispatch.Files),
            files=Page(files),assemblies=Page(assemblies),warnings=Page(warnings)};
        if(page==null)return report;
        return new {report.baseSha,report.depth,summary,coverage,changeCount=page.Count,changes=page.Result(),
            report.symbols,report.tests,report.callers,report.members,report.possibleConsumers,report.contracts,
            report.possibleFiles,report.files,report.assemblies,report.warnings};
    }

    static bool IsTestAttribute(AttributeSyntax attribute)
    {
        var name=attribute.Name.GetLastToken().ValueText;
        if(name.EndsWith("Attribute",StringComparison.Ordinal))name=name[..^9];
        return name is "Test" or "TestCase" or "TestCaseSource" or "UnityTest" or "Fact" or "Theory" or "TestMethod" or "DataTestMethod";
    }
}
