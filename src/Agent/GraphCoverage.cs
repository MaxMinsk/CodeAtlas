sealed partial class CodeIndex
{
    public IEnumerable<(string Assembly,ErrorGroup Error)> ErrorDetails =>
        assemblyErrors.SelectMany(pair=>pair.Value.Select(group=>(pair.Key,group)));

    public record Issue(string Assembly,string Code,ErrorSite Site);
    public IEnumerable<Issue> Issues()=>ErrorDetails.SelectMany(row=>
        (row.Error.Sites??[]).Select(site=>new Issue(row.Assembly,row.Error.Code,site)));

    public bool CompleteDiagnostics=>ErrorDetails.Sum(x=>x.Error.Sites?.Length??0)==Errors;
    public Dictionary<string,string> SkipReasons {get;}=new(StringComparer.Ordinal);
    public bool TextOnlyIndex {get;set;}
    public void DescribeSkips(GitSource git,Options options,CodeIndex? basis)
    {
        if(Skipped==SkipReasons.Count||Tree==null)return;
        // A disk snapshot has no raw bytes. Bound the extra work on cache hits,
        // and never retry a large blob just to classify a skipped input.
        int probes=0;
        foreach(var (path,id) in Tree){
            if(Files.ContainsKey(path)||SkipReasons.ContainsKey(path))continue;
            if(basis?.Tree?.GetValueOrDefault(path)==id&&basis.SkipReasons.TryGetValue(path,out var prior)){
                SkipReasons[path]=prior;
                continue;
            }
            string reason="unknown";
            if(++probes<=32)try{
                long size=git.Worktree?.Contains(id)==true?git.Worktree.Read(id).LongLength:
                    long.Parse(git.Run("cat-file","-s",id).Trim(),System.Globalization.CultureInfo.InvariantCulture);
                if(size>options.MaxKiB*1024L)reason="sizeLimit";
                else if(size<=1024*1024){
                    var bytes=git.ReadBlobBytes(new(){{path,id}},options.MaxKiB).Single().Bytes;
                    if(bytes!=null)reason=System.Text.Encoding.UTF8.GetString(bytes).TrimStart('\uFEFF')
                        .StartsWith("version https://git-lfs.github.com/spec/",StringComparison.Ordinal)?"gitLfsPointer":"binaryOrInvalidText";
                }
            }catch(Exception e) when(e is InvalidOperationException or IOException or FormatException or UnauthorizedAccessException){ }
            SkipReasons[path]=reason;
        }
    }
}

sealed partial record AgentQuery
{
    static object Health(CodeIndex data)
    {
        var unity=data.Unity?.Summary;
        return new {ready=true,errors=data.Errors,skipped=data.Skipped,diagnosticsComplete=data.CompleteDiagnostics,
            textOnly=unity?.TextOnly??0,unresolvedExternal=unity?.UnresolvedExternal??0,
            assembliesWithErrors=data.AssembliesWithErrors,semanticIndex=!data.TextOnlyIndex&&!data.DocumentsOnly,
            incomplete=data.Errors!=0||data.Skipped!=0||unity?.TextOnly>0||unity?.UnresolvedExternal>0||data.DocumentsOnly||data.TextOnlyIndex};
    }

    static object Coverage(CodeIndex data,CodeIndex? basis,Action<string>? warn=null)
    {
        if(data.Errors>0||basis?.Errors>0)warn?.Invoke("Roslyn diagnostics may limit graph coverage. Use diagnostics for details.");
        if(data.Skipped>0||basis?.Skipped>0)warn?.Invoke("Skipped files are absent from the graph. Use diagnostics for reasons.");
        if(data.TextOnlyIndex||data.DocumentsOnly)warn?.Invoke("No semantic index for this snapshot.");
        if(data.Unity?.Summary is {UnresolvedExternal:>0} or {TextOnly:>0}||basis?.Unity?.Summary is {UnresolvedExternal:>0} or {TextOnly:>0})
            warn?.Invoke("Unresolved assembly references or text-only sources may hide consumers.");
        bool known=basis!=null&&data.CompleteDiagnostics&&basis.CompleteDiagnostics;
        int? added=null,removed=null;
        if(known){
            int shared=0;
            var counts=basis!.Issues().GroupBy(x=>x).ToDictionary(g=>g.Key,g=>g.Count());
            foreach(var item in data.Issues())
                if(counts.GetValueOrDefault(item)>0){counts[item]--;shared++;}
            added=data.Errors-shared;
            removed=basis.Errors-shared;
        }else if(basis!=null)warn?.Invoke("Diagnostic identity incomplete. Rebuild an older cache or narrow the comparison.");
        AgentMetrics.Coverage(data,basis,added,removed);
        return new {current=Health(data),baseline=basis==null?null:Health(basis),
            diagnostics=new {comparable=known,added,removed,identity="assembly, code, file, line, column, message"}};
    }

    object Diagnostics(CodeIndex data,CodeIndex? basis)
    {
        bool Match(string name)=>Value==null||Value.Equals(name,StringComparison.OrdinalIgnoreCase);
        var errors=data.ErrorDetails.Where(x=>Match(x.Assembly)).OrderBy(x=>x.Assembly,StringComparer.Ordinal);
        var groups=errors.Select(x=>new {x.Assembly,x.Error.Code,
            count=File==null?x.Error.Count:x.Error.Sites?.Count(s=>s.File==File),
            examples=x.Error.Examples.Where(e=>File==null||e.File==File),
            complete=(x.Error.Sites?.Length??0)==x.Error.Count}).Where(x=>x.count!=0||!x.complete);
        var sites=data.Issues().Where(i=>Match(i.Assembly)&&(File==null||i.Site.File==File))
            .OrderBy(i=>i.Site.File,StringComparer.Ordinal).ThenBy(i=>i.Site.Line).ThenBy(i=>i.Site.Column)
            .Select(i=>new {i.Assembly,i.Code,i.Site.File,i.Site.Line,i.Site.Column,i.Site.MessageId});
        var skips=data.SkipReasons.Where(p=>(File==null||p.Key==File)&&Match(data.Unity?.Owner(p.Key)??"CodeAtlasSnapshot"))
            .Select(p=>new {file=p.Key,assembly=data.Unity?.Owner(p.Key),reason=p.Value});
        return new {coverage=Coverage(data,basis),groups=Page(groups),locations=Page(sites),skipped=Page(skips),
            skippedDetailsAvailable=data.Skipped==data.SkipReasons.Count};
    }
}
