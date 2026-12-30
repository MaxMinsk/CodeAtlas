using System.Text;

sealed partial class LocalReview
{
    // Read a bounded set of changed files only on explicit request. These hits
    // belong to the working tree, never to a committed search or Roslyn graph.
    sealed record LocalHit(string File,int Line,int Column,int Length,string Text,string? Version);
    async Task<IResult> SearchWorkingFiles(Request request,LocalCheckout.State state,CancellationToken token)
    {
        var query=request.Text?.Trim();
        if(request.View!="all"||string.IsNullOrEmpty(query)||query.Length>512||query.IndexOfAny(['\r','\n','\0'])>=0)
            return Error("Enter a single line of up to 512 characters.",400);

        var files=await checkout.Files("all",state.Head,token);
        var hits=new List<LocalHit>();
        const int maxHits=100;
        long remaining=64L*1024*1024;
        int skipped=0,inspected=0;
        bool limited=false;
        var utf8=new UTF8Encoding(false,true);
        foreach(var file in files){
            token.ThrowIfCancellationRequested();
            if(file.Status=="removed")continue;
            if(remaining==0||hits.Count==maxHits||inspected>=5000){limited=true;break;}
            inspected++;
            try{
                long limit=Math.Min(remaining,Math.Min(options.MaxKiB,2048)*1024L);
                var bytes=await ReadLocal(file.Path,limit,token);
                if(bytes==null){skipped++;continue;}
                remaining-=bytes.Length;
                if(bytes.AsSpan().Contains((byte)0)){skipped++;continue;}
                var text=utf8.GetString(bytes);
                if(text.StartsWith("version https://git-lfs.github.com/spec/",StringComparison.Ordinal)){skipped++;continue;}
                int line=0;
                foreach(var range in text.AsSpan().Split('\n')){
                    line++;
                    var row=text.AsSpan(range).TrimEnd('\r');
                    int column=row.IndexOf(query,StringComparison.OrdinalIgnoreCase);
                    if(column<0)continue;
                    if(hits.Count==maxHits){limited=true;break;}
                    int start=Math.Max(0,column-100),end=Math.Min(row.Length,column+query.Length+120);
                    hits.Add(new(file.Path,line,column-start+1,query.Length,row[start..end].ToString(),file.Version));
                }
            }
            catch(Exception ex) when(ex is IOException or InvalidDataException or UnauthorizedAccessException or DecoderFallbackException){
                skipped++;
            }
        }
        if(state!=await checkout.Current(token))return Error("Checkout changed. Search again.");
        return Results.Ok(new {state.Branch,state.Head,hits,skipped,limited});
    }
}
