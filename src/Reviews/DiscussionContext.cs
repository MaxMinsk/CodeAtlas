using Note = LocalReview.Note;

// Only quotes from local discussions. A quiet thread is not a decision.
static class DiscussionContext
{
    public record Summary(string Id,string Path,int Line,string Side,string? Branch,bool OtherBranch,
        string Status,DateTimeOffset Updated,string Question,string? LastReply,string? From);
    public record Related(int Total,Dictionary<string,int> ByFile,Summary[] Examples);
    public record Match(string Id,string Path,int Line,string? Branch,bool OtherBranch,string Status,
        DateTimeOffset Updated,string Field,string Preview);

    static string Clip(string text,int hit=0,int length=0)
    {
        const int limit=120;
        int start=Math.Max(0,hit-(limit-length)/2);
        if(start>0&&char.IsLowSurrogate(text[start]))start--;
        int end=Math.Min(text.Length,start+limit-(start>0?1:0));
        if(end<text.Length)
        {
            end--;
            if(char.IsHighSurrogate(text[end-1]))end--;
        }
        return (start>0?"…":"")+text[start..end].ReplaceLineEndings(" ").Trim()+(end<text.Length?"…":"");
    }

    static DateTimeOffset Updated(Note n)=>n.Replies?.LastOrDefault()?.Date??n.Date;

    public static Summary Describe(Note note)
    {
        var last=note.Replies?.LastOrDefault();
        return new(note.Id,note.Path,note.Line,note.Side,note.Branch,note.OtherBranch,note.Status,
            Updated(note),Clip(note.Body),last==null?null:Clip(last.Body),last==null?null:last.FromUser?"user":"agent");
    }

    public static Match? Search(Note note,string query)
    {
        Match? Find(string field,string value)
        {
            int index=value.IndexOf(query,StringComparison.OrdinalIgnoreCase);
            return index<0?null:new(note.Id,note.Path,note.Line,note.Branch,note.OtherBranch,note.Status,
                Updated(note),field,Clip(value,index,query.Length));
        }
        if(Find("question",note.Body) is {} question)return question;
        foreach(var reply in (note.Replies??[]).Reverse())
            if(Find(reply.FromUser?"user":"agent",reply.Body) is {} match)return match;
        return Find("excerpt",note.Text)??Find("path",note.Path);
    }

    public static Related? ForPage(GitSource git,LocalCheckout.State state,List<Note> current,
        Note[] page,CancellationToken token)
    {
        if(page.Length==0)return null;
        var files=page.Select(n=>n.Path).ToHashSet(StringComparer.Ordinal);
        var anchors=page.Where(n=>!string.IsNullOrWhiteSpace(n.Text)).Select(n=>(n.Path,n.Text)).ToHashSet();
        bool Relevant(Note n)=>files.Contains(n.Path);
        var history=LocalReview.WithHistory(git,state,current.Where(Relevant).ToList(),Relevant,token)
            .Where(n=>n.OtherBranch||n.Status!="pending").ToArray();
        if(history.Length==0)return null;
        var counts=history.GroupBy(n=>n.Path).ToDictionary(group=>group.Key,group=>group.Count());
        var examples=history.OrderByDescending(n=>anchors.Contains((n.Path,n.Text)))
            .Take(2).Select(Describe).ToArray();
        return new(history.Length,counts,examples);
    }
}
