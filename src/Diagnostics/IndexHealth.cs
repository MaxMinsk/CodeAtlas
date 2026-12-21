// Interactive details stay local to the open revision and never enter diagnostics.zip.
static class IndexHealth
{
    sealed record Row(string Assembly,string Code,string Reason,string? File,int Line,int Column,string? Message,int Count,bool Skipped);

    static IEnumerable<Row> Rows(CodeIndex index)
    {
        foreach(var (assembly,error) in index.ErrorDetails.OrderBy(g=>g.Assembly,StringComparer.Ordinal)){
            var reason=DiagnosticReport.Category(error.Code);
            int shown=0;
            if(error.Sites is {Length:>0} sites){
                foreach(var site in sites){
                    var example=error.Examples.FirstOrDefault(x=>x.File==site.File&&x.Line==site.Line&&x.Column==site.Column);
                    yield return new(assembly,error.Code,reason,site.File,site.Line,site.Column,example?.Message,1,false);
                    shown++;
                }
            }else{
                foreach(var sample in error.Examples){
                    yield return new(assembly,error.Code,reason,sample.File,sample.Line,sample.Column,sample.Message,1,false);
                    shown++;
                }
            }
            if(shown<error.Count)yield return new(assembly,error.Code,reason,null,0,0,"Locations unavailable in this snapshot",error.Count-shown,false);
        }
        foreach(var (path,key) in index.SkipReasons){
            string reason=key switch {
                "sizeLimit"=>"file exceeds size limit","gitLfsPointer"=>"Git LFS pointer",
                "binaryOrInvalidText"=>"binary or invalid text",_=>"unknown skip reason"
            };
            yield return new(index.Unity?.Owner(path)??"CodeAtlasSnapshot","Skipped",reason,path,0,0,null,1,true);
        }
        if(index.Skipped>index.SkipReasons.Count)
            yield return new("Unknown","Skipped","unknown skip reason",null,0,0,null,index.Skipped-index.SkipReasons.Count,true);
    }

    public static object Page(CodeIndex index,string? assembly,string? file,string? reason,int offset,CancellationToken token)
    {
        const int limit=60;
        var reasons=new SortedDictionary<string,int>();
        var entries=new List<Row>();
        int matches=0,total=0;
        foreach(var row in Rows(index)){
            if((total++&255)==0)token.ThrowIfCancellationRequested();
            if(assembly?.Length>0&&!row.Assembly.Contains(assembly,StringComparison.OrdinalIgnoreCase))continue;
            if(file?.Length>0&&row.File?.Contains(file,StringComparison.OrdinalIgnoreCase)!=true)continue;
            string key=row.Code+" · "+row.Reason;
            reasons[key]=reasons.GetValueOrDefault(key)+row.Count;
            if(reason?.Length>0&&reason!=key)continue;
            if(matches++>=offset&&entries.Count<limit)entries.Add(row);
        }
        return new {index.Errors,index.Skipped,index.AssembliesWithErrors,index.CompleteDiagnostics,
            semantic=!index.TextOnlyIndex&&!index.DocumentsOnly,reasons,entries,matches,offset,limit};
    }
}
