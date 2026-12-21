using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

sealed partial record AgentQuery
{
    // A combined check must finish scanning even after the response page fills
    // because every declaration can contribute a caller or a test.
    sealed class ChangePage(int offset,int limit)
    {
        readonly List<object> rows=[];
        public int Count {get;private set;}
        public bool More=>Count>offset+limit;
        public void Add(object row)
        {
            if (Count++>=offset && rows.Count<limit) rows.Add(row);
        }
        public object Result()=>new {symbol=(object?)null,items=rows,nextOffset=More?(int?)(offset+limit):null};
    }

    string[] ChangePaths(IEnumerable<string> changes,Options options) =>
        changes.Where(options.Accepts).Where(p=>File==null||p==File).Distinct()
            .Order(StringComparer.Ordinal).ToArray();

    object ChangedSymbols(CodeIndex before,CodeIndex after,IEnumerable<string> changes,Options options)
    {
        var paths=ChangePaths(changes,options);
        var page=new ChangePage(Offset,Limit);
        var fallback=new CSharpParseOptions(preprocessorSymbols:options.Defines);
        foreach(var path in paths){
            ScanFile(before,after,path,fallback,page);
            if(page.More)break;
        }
        return new {baseSha=before.Sha,files=paths.Length,symbols=page.Result()};
    }

    static void ScanFile(CodeIndex before,CodeIndex after,string path,CSharpParseOptions fallback,ChangePage? page,
        Action<MemberDeclarationSyntax?,MemberDeclarationSyntax?>? changed=null,HashSet<string>? warnings=null)
    {
        before.Files.TryGetValue(path,out var left);
        after.Files.TryGetValue(path,out var right);
        if(left==null&&right==null||left==null&&before.Tree?.ContainsKey(path)==true||
            right==null&&after.Tree?.ContainsKey(path)==true){
            warnings?.Add(path+" · unavailable");
            page?.Add(new {file=path,kind="unavailable"});
            return;
        }
        var parse=after.Unity?.ParseOptions(path)??before.Unity?.ParseOptions(path)??fallback;
        bool matched=false;
        void Match(MemberDeclarationSyntax? old,MemberDeclarationSyntax? next){
            matched=true;
            changed!(old,next);
        }
        var diff=SemanticComparer.CompareWithRoots(path,left?.Lines??[],right?.Lines??[],parse,default,
            out var oldRoot,out var newRoot,changed:changed==null?null:Match);
        var assembly=(right==null?before:after).Unity?.Owner(path);
        if(!diff.Parsed){
            warnings?.Add(path+" · parse failed");
            page?.Add(new {file=path,assembly,kind="unparsed"});
            return;
        }
        int start=page?.Count??0;
        if(page!=null){
            foreach(var m in diff.Members.Where(m=>m.Kind!="unchanged"||m.Moved))
                page.Add(new {file=path,assembly,m.Name,m.Kind,m.Moved,m.OldStart,m.OldEnd,m.NewStart,m.NewEnd});
        }
        var a=Types(oldRoot);
        var b=Types(newRoot);
        foreach(var key in a.Keys.Union(b.Keys)){
            var old=a.GetValueOrDefault(key);
            var next=b.GetValueOrDefault(key);
            if(old.Signature==next.Signature)continue;
            if(changed!=null)Match(old.Node,next.Node);
            page?.Add(new {file=path,assembly,name=key,kind=old.Signature==null?"added":next.Signature==null?"removed":"modified",
                oldStart=old.Line,newStart=next.Line});
        }
        if(page?.Count==start&&diff.Kind!="unchanged")page.Add(new {file=path,assembly,diff.Kind});
        if(!matched&&diff.Kind=="modified"&&!diff.Members.Any(m=>m.Moved))
            warnings?.Add(path+" · no matching changed declaration");
    }

    static Dictionary<string,(string Signature,int Line,BaseTypeDeclarationSyntax Node)> Types(SyntaxNode root)
    {
        var result=new Dictionary<string,(string,int,BaseTypeDeclarationSyntax)>();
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
