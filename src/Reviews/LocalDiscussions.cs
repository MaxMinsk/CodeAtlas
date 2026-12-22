using System.Text.Json;

sealed partial class LocalReview
{
    public partial record Note
    {
        public string Status=>StatusAt(DateTimeOffset.UtcNow);
        public string StatusAt(DateTimeOffset now)
        {
            if(Resolved)return "resolved";
            var last=Replies?.LastOrDefault();
            var since=last is {FromUser:false}?last.Date:ChangedAt;
            if(since==null)return "pending";
            return now-since.Value>=TimeSpan.FromHours(24)?"archived":"waiting";
        }
    }

    // Only track an excerpt that was actually present in this worktree. The
    // source being viewed can instead be a PR, a remote ref or the staging area.
    static bool? ContainsAnchor(GitSource repo,Note note,bool exact=false)
    {
        if(note.Side!="RIGHT"||string.IsNullOrWhiteSpace(note.Text)||!GitSource.ValidFilePath(note.Path))return null;
        try
        {
            var file=repo.Root;
            foreach(var part in note.Path.Split('/'))
            {
                if(part.Contains(':')||part.Equals(".git",StringComparison.OrdinalIgnoreCase))return null;
                file=Path.Join(file,part);
                if((File.GetAttributes(file)&FileAttributes.ReparsePoint)!=0)return null;
            }
            const int limit=2*1024*1024;
            using var stream=new FileStream(file,FileMode.Open,FileAccess.Read,FileShare.ReadWrite|FileShare.Delete);
            if(!stream.CanSeek||stream.Length>limit)return null;
            using var reader=new StreamReader(stream,new System.Text.UTF8Encoding(false,true));
            string content=reader.ReadToEnd().ReplaceLineEndings("\n");
            if(content.Contains('\0'))return null;
            if(!exact)return ("\n"+content+"\n").Contains("\n"+note.Text+"\n",StringComparison.Ordinal);
            var lines=content.Split('\n');
            int end=Math.Max(note.Line,note.EndLine);
            return note.Line>=1&&end<=lines.Length&&string.Join("\n",lines,note.Line-1,end-note.Line+1)==note.Text;
        }
        catch(Exception e) when(e is IOException or UnauthorizedAccessException or ArgumentException or NotSupportedException)
        {
            return null;
        }
    }

    // No background service. Observe only active anchors on reads and persist
    // the first observation, so reopening the application cannot reset the clock.
    public static async Task<List<Note>> Discussions(GitSource repo,LocalCheckout.State state,string? file,
        bool history,CancellationToken token)
    {
        bool Match(Note n)=>file==null||n.Path==file;
        var notes=LoadNotes(repo,state.Branch);
        var changed=new Dictionary<string,Note>();
        foreach(var note in notes.Where(n=>Match(n)&&n.Tracking&&n.Status=="pending"))
        {
            token.ThrowIfCancellationRequested();
            if(ContainsAnchor(repo,note)==false)changed[note.Id]=note;
        }
        if(changed.Count>0)
            notes=await Edit(repo,state,current=>{
                for(int i=0;i<current.Count;i++)
                {
                    var n=current[i];
                    if(changed.TryGetValue(n.Id,out var prior)&&n.Status=="pending"&&
                        n.Replies?.LastOrDefault()?.Id==prior.Replies?.LastOrDefault()?.Id)
                        current[i]=n with {ChangedAt=DateTimeOffset.UtcNow};
                }
            },token);
        var result=notes.Where(Match).Select(n=>n with {Branch=state.Branch}).ToList();
        return history?WithHistory(repo,state,result,Match,token):result;
    }

    internal static List<Note> WithHistory(GitSource repo,LocalCheckout.State state,List<Note> result,
        Func<Note,bool> match,CancellationToken token)
    {
        var here=StorePath(repo,state.Branch);
        var folder=Path.GetDirectoryName(here)!;
        if(!Directory.Exists(folder))return result;
        var ids=result.Select(n=>n.Id).ToHashSet();
        foreach(string path in Directory.EnumerateFiles(folder,"*.json"))
        {
            token.ThrowIfCancellationRequested();
            string name=Path.GetFileNameWithoutExtension(path);
            if(path==here||name.Length!=24||!name.All(Uri.IsHexDigit))continue;
            try
            {
                using var stream=new FileStream(path,FileMode.Open,FileAccess.Read,FileShare.Read|FileShare.Delete);
                foreach(var n in JsonSerializer.Deserialize<List<Note>>(stream)??[])
                    if(match(n)&&ids.Add(n.Id))result.Add(n with {OtherBranch=true});
            }
            catch(Exception e) when(e is IOException or UnauthorizedAccessException or JsonException)
            {
                // An unavailable older branch should not hide current discussions.
            }
        }
        return result.OrderByDescending(n=>n.Replies?.LastOrDefault()?.Date??n.Date).ThenBy(n=>n.Id,StringComparer.Ordinal).ToList();
    }

    async Task<IResult> Discuss(Request r,LocalCheckout.State state,CancellationToken token)
    {
        if(r.Path==null||!GitSource.ValidFilePath(r.Path))return Error("Invalid path.",400);
        if(r.Action=="threads")
        {
            var notes=await Discussions(git,state,r.Path,true,token);
            return Results.Ok(new {state.Branch,state.Head,notes});
        }
        if(r.Branch==null||string.IsNullOrWhiteSpace(r.Body)||r.Body.Length>16000)
            return Error("Enter a local comment of up to 16,000 characters.",400);
        var now=DateTimeOffset.UtcNow;
        Note? saved=null;
        if(r.Action=="code-add")
        {
            int end=r.EndLine??r.Line;
            if(r.Line<1||end<r.Line||end-r.Line>=20||r.Text==null||r.Text.Length>8192||
                r.Before?.Length>8192||r.After?.Length>8192||r.SourceSha is not {Length:40 or 64}||!r.SourceSha.All(Uri.IsHexDigit))
                return Error("Choose up to 20 lines (8,192 characters) in a Code snapshot.",400);
            saved=new(Guid.NewGuid().ToString("N")[..12],r.Path,"RIGHT",r.Line,r.Body.Trim(),r.Text,
                r.Before??"",r.After??"","code",state.Head,r.SourceSha,Hash(r.Text),now,EndLine:end,Branch:state.Branch);
        }
        else
        {
            var note=(await Discussions(git,state,r.Path,true,token)).FirstOrDefault(n=>n.Id==r.Id);
            if(note==null)return Error("Discussion no longer available. Refresh and try again.");
            saved=note;
        }
        bool track=ContainsAnchor(git,saved,true)==true;
        var updated=await Edit(git,state,notes=>{
            int index=notes.FindIndex(n=>n.Id==saved.Id);
            if(r.Action=="respond")
            {
                var existing=index>=0?notes[index]:saved;
                if(index<0&&!existing.OtherBranch)throw new InvalidDataException("Missing discussion.");
                var reply=new Reply(Guid.NewGuid().ToString("N")[..12],r.Body.Trim(),now,true,true);
                saved=existing with {Resolved=false,ChangedAt=null,OtherBranch=false,Branch=state.Branch,
                    Replies=[..existing.Replies??[],reply]};
            }
            saved=saved with {Tracking=track};
            if(index<0)notes.Add(saved);
            else notes[index]=saved;
        },token);
        return Results.Ok(new {notes=updated,added=saved});
    }
}
