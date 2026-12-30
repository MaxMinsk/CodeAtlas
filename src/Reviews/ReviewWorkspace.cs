using System.Text.Json.Serialization;

sealed partial class LocalReview
{
    // Desktop uses a new loopback origin on restart. Persist only bounded
    // coordinates, file versions and masks, independently of questions and drafts.
    public record ReviewPoint(string Path,bool Continuous,double Top,double Left,bool Folded,
        bool Full,int[] Hunks,int Line=0,bool Previous=false,double Offset=0,
        [property:JsonIgnore(Condition=JsonIgnoreCondition.WhenWritingDefault)] bool Expanded=false);
    sealed record Bookmark(string Scope,ReviewPoint Point);
    sealed record ViewedFile(string Path,string Version);

    async Task<IResult> ReviewWorkspace(Request r,CancellationToken token)
    {
        var folder=Path.GetDirectoryName(StorePath(git,""))!;
        var settings=Path.Combine(folder,"review-masks.json");
        var bookmarks=Path.Combine(folder,"review-positions.json");
        if(r.Action=="review-masks")
        {
            if(r.Masks is not {Length:<=64} masks||masks.Any(s=>string.IsNullOrWhiteSpace(s)||s.Length>128||s.Any(char.IsControl)))
                return Error("Use up to 64 file masks of at most 128 characters each.",400);
            await EditStored<string>(settings,list=>{list.Clear();list.AddRange(masks);},token);
            return Results.Ok(new {ok=true});
        }
        if(r.Scope?.Length>2048||r.ViewedScope?.Length>2048)return Error("Invalid review scope.",400);
        var key=Hash(r.Scope??"");
        // A PR's viewed versions span revisions, while its position belongs to one diff.
        string ViewedPath(string scope)=>Path.Combine(folder,"review-viewed",Hash(scope)+".json");
        if(r.Action=="review-viewed")
        {
            if(string.IsNullOrEmpty(r.Scope)||string.IsNullOrEmpty(r.Path)||r.Path.Length>4096||
                !GitSource.ValidFilePath(r.Path)||r.Version is {Length:0 or >512}||r.Version?.Any(char.IsControl)==true)
                return Error("Invalid viewed file.",400);
            await EditStored<ViewedFile>(ViewedPath(r.Scope),list=>{
                list.RemoveAll(item=>item.Path==r.Path);
                if(r.Version!=null)list.Add(new(r.Path,r.Version));
                if(list.Count>3000)list.RemoveRange(0,list.Count-3000);
            },token);
            return Results.Ok(new {ok=true});
        }
        if(r.Action=="review-load")
        {
            var point=r.Scope==null?null:LoadStored<Bookmark>(bookmarks).Find(b=>b.Scope==key)?.Point;
            var viewed=r.ViewedScope==null?null:LoadStored<ViewedFile>(ViewedPath(r.ViewedScope))
                .Select(item=>new[]{item.Path,item.Version});
            return Results.Ok(new {point,viewed,masks=File.Exists(settings)?LoadStored<string>(settings):null});
        }
        if(string.IsNullOrEmpty(r.Scope)||r.Point is not {} p||string.IsNullOrEmpty(p.Path)||!GitSource.ValidFilePath(p.Path)||
            p.Path.Length>4096||p.Top is <0 or >100000000||p.Left is <0 or >100000000||p.Line<0||
            Math.Abs(p.Offset)>100000||p.Hunks is not {Length:<=256}||p.Hunks.Any(n=>n<0))
            return Error("Invalid review position.",400);
        await EditStored<Bookmark>(bookmarks,list=>{
            list.RemoveAll(b=>b.Scope==key);
            list.Add(new(key,p));
            if(list.Count>96)list.RemoveRange(0,list.Count-96);
        },token);
        return Results.Ok(new {ok=true});
    }
}
