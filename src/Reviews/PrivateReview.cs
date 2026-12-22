using System.Globalization;

sealed partial class LocalReview
{
    // Separate from checkout notes, GitHub drafts and the disposable revision cache.
    sealed record Question(string Pull,string Head,string? BaseSha,string? Commit,string Path,string? PreviousPath,
        int Line,int EndLine,string Side,string Text,string Before,string After,Reply[] Messages)
    {
        public string Id=>Messages[0].Id;
        public bool Pending=>Messages[^1].FromUser;
    }
    static string PrivateFolder(GitSource repo)=>Path.Combine(Path.GetDirectoryName(StorePath(repo,""))!,"pulls");
    static string QuestionPath(GitSource repo)=>Path.Combine(PrivateFolder(repo),"questions.json");
    static bool ValidPull(string? name)
    {
        int pos=name?.IndexOf('#')??-1;
        return pos>0&&ReviewHub.ValidRepository(name![..pos])&&
            int.TryParse(name[(pos+1)..],NumberStyles.None,CultureInfo.InvariantCulture,out int number)&&number>0;
    }
    static bool Sha(string? value)=>value is {Length:40 or 64}&&value.All(Uri.IsHexDigit);
    static bool ValidBody(string? body)=>!string.IsNullOrWhiteSpace(body)&&body.Length<=16000;

    async Task<IResult> PrivateReview(Request r,CancellationToken token)
    {
        if(!ValidPull(r.Pull)||r.Reader is not {Length:32}||!r.Reader.All(Uri.IsHexDigit))
            return Error("Choose a pull request.",400);
        string pull=r.Pull!.ToLowerInvariant();
        string store=QuestionPath(git);
        string active=Path.Combine(PrivateFolder(git),"active-"+r.Reader);
        if(r.Action=="pr-leave")
        {
            if(File.Exists(active))File.Delete(active);
            return Results.Ok(new {ok=true});
        }
        string Version()=>File.GetLastWriteTimeUtc(store).Ticks.ToString(CultureInfo.InvariantCulture);
        if(r.Action=="pr-list")
        {
            if(!File.Exists(store))return Results.Ok(new {questions=Array.Empty<Question>(),version=Version()});
            // One short-lived marker per open review. A crashed window cannot pin a PR indefinitely.
            if(DateTime.UtcNow-File.GetLastWriteTimeUtc(active)>TimeSpan.FromSeconds(15))
                await File.WriteAllTextAsync(active,pull,token);
            string version=Version();
            if(r.Preview==version)return Results.Ok(new {version});
            var questions=LoadStored<Question>(store).Where(n=>n.Pull==pull);
            return Results.Ok(new {questions,version});
        }
        if(r.Action=="pr-ask"&&!ValidBody(r.Body))return Error("Enter a question of up to 16,000 characters.",400);
        if(r.Action=="pr-ask"&&r.Id==null&&(!Sha(r.Head)||r.SourceSha!=null&&!Sha(r.SourceSha)||
            r.Target!=null&&!Sha(r.Target)||r.Path==null||!GitSource.ValidFilePath(r.Path)||
            r.PreviousPath!=null&&!GitSource.ValidFilePath(r.PreviousPath)||r.Side is not ("LEFT" or "RIGHT")||
            r.Line<1||r.EndLine is int end&&(end<r.Line||end-r.Line>=20)||r.Text==null||r.Text.Length>8192||r.Before?.Length>8192||r.After?.Length>8192))
            return Error("Choose a line in the reviewed revision.",400);
        var notes=await EditStored<Question>(store,list=>{
            int index=list.FindIndex(q=>q.Pull==pull&&q.Id==r.Id);
            if(r.Action=="pr-read"||r.Id!=null)
            {
                if(index<0)throw new InvalidDataException("Question not found in this pull request.");
                if(r.Action=="pr-read")
                {
                    var q=list[index];
                    list[index]=q with {Messages=q.Messages.Select(m=>m.Id==r.Preview?m with {Read=true}:m).ToArray()};
                    return;
                }
            }
            var message=new Reply("pr-"+Guid.NewGuid().ToString("N")[..16],r.Body!.Trim(),DateTimeOffset.UtcNow,true,true);
            if(index>=0)list[index]=list[index] with {Messages=[..list[index].Messages,message]};
            else list.Add(new(pull,r.Head!,r.Target,r.SourceSha,r.Path!,r.PreviousPath,r.Line,r.EndLine??r.Line,r.Side!,
                r.Text!,r.Before??"",r.After??"",[message]));
        },token);
        if(r.Action=="pr-ask")await File.WriteAllTextAsync(active,pull,token);
        return Results.Ok(new {questions=notes.Where(n=>n.Pull==pull)});
    }

    static HashSet<string> ActiveReviews(GitSource git)
    {
        var opened=new HashSet<string>();
        var folder=PrivateFolder(git);
        if(!Directory.Exists(folder))return opened;
        foreach(string file in Directory.EnumerateFiles(folder,"active-*"))
        {
            try
            {
                if(DateTime.UtcNow-File.GetLastWriteTimeUtc(file)>TimeSpan.FromSeconds(45))continue;
                var name=File.ReadAllText(file);
                if(ValidPull(name))opened.Add(name);
            }
            catch(IOException){/* The tab may have closed. */}
        }
        return opened;
    }

    public static object Questions(GitSource git,string? selector,int limit,int offset)
    {
        var all=LoadStored<Question>(QuestionPath(git));
        if(selector?.StartsWith("pr-",StringComparison.Ordinal)==true)
        {
            var thread=all.Find(n=>n.Messages.Any(m=>m.Id==selector))??throw new ArgumentException("Unknown question ID.");
            return new {ok=true,thread};
        }
        var pending=all.Where(q=>q.Pending).ToList();
        var choices=pending.GroupBy(q=>q.Pull).Select(g=>new {pull=g.Key,count=g.Count()}).ToList();
        string? pull=null;
        if(selector!=null)
        {
            if(ValidPull(selector))pull=selector.ToLowerInvariant();
            else if(int.TryParse(selector.TrimStart('#'),out int number)&&number>0)
            {
                choices.RemoveAll(c=>!c.pull.EndsWith("#"+number,StringComparison.Ordinal));
                if(choices.Count==1)pull=choices[0].pull;
            }
            else throw new ArgumentException("Specify a PR number, owner/repo#number or question ID.");
        }
        else
        {
            var active=ActiveReviews(git);
            if(active.Count==1)pull=active.Single();
            else if(choices.Count==1&&active.Count==0)pull=choices[0].pull;
        }
        if(pull==null&&choices.Count>0)return new {ok=true,choosePull=true,choices};
        var threads=pending.Where(n=>n.Pull==pull).ToList();
        var items=threads.Skip(offset).Take(limit).Select(n=>new {
            id=n.Messages[^1].Id,n.Path,n.PreviousPath,n.Line,n.EndLine,n.Side,n.Head,n.BaseSha,n.Commit,
            n.Before,n.Text,n.After,question=n.Messages[^1].Body,earlier=n.Messages.Length-1
        }).ToArray();
        return new {ok=true,pull,total=threads.Count,items,nextOffset=offset+items.Length<threads.Count?(int?)(offset+items.Length):null};
    }

    public static async Task<object> Answer(GitSource git,string id,string body)
    {
        if(!ValidBody(body))throw new ArgumentException("Supply an answer of up to 16,000 characters.");
        var reply=new Reply("pa-"+Guid.NewGuid().ToString("N")[..16],body.Trim(),DateTimeOffset.UtcNow);
        await EditStored<Question>(QuestionPath(git),list=>{
            int index=list.FindIndex(q=>q.Pending&&q.Messages[^1].Id==id);
            if(index<0)throw new ArgumentException("Question already answered or changed. Check questions ID before retrying.");
            list[index]=list[index] with {Messages=[..list[index].Messages,reply]};
        },default);
        return new {ok=true,questionId=id,reply};
    }
}
