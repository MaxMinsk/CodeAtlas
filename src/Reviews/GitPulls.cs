using System.Diagnostics;
using System.Text.RegularExpressions;

// Read only advertised Git refs. We cannot determine the open/closed state from
// the lack of a merge ref, or the PR author from the last commit's author.
sealed class GitPulls(GitSource git,string repository,bool demo)
{
    private const int CatalogLimit=300;
    private const string MissingObjects="This Git ref is available, but its objects are missing locally. Sign in with GitHub CLI to load files.";
    private sealed record Entry(PullItem Item,string? From,string? To,string Head,string Base,string Description,
        string? CompareWith=null,string? Advertised=null);
    private sealed record Catalog(string Snapshot,Dictionary<int,Entry> Entries,bool Limited,DateTimeOffset Expires);
    private readonly SemaphoreSlim gate=new(1);
    private Catalog? cached;

    public bool Limited => Volatile.Read(ref cached)?.Limited==true;

    // Only use proven merges. A Blame click must not fetch a remote ref catalog.
    public int? KnownMerge(string sha,string id)
    {
        var catalog=Volatile.Read(ref cached);
        var entries=demo ? Demo(sha) : catalog?.Snapshot==sha ? catalog.Entries : null;
        return entries?.Values.FirstOrDefault(e=>e.Item.State=="merged" &&
            (e.To==id || e.Advertised==id))?.Item.Number;
    }

    public async Task<PullPage> List(string sha,string state,string? author,string? query,int page,
        bool refresh,CancellationToken token)
    {
        var catalog=await Read(sha,refresh,token);
        var items=catalog.Values.Select(x=>x.Item).OrderByDescending(x=>x.Number).ToArray();
        int? exact=query?.StartsWith('#')==true && int.TryParse(query.AsSpan(1),out var n) ? n : null;
        var filtered=items.Where(p=>(state=="all" || p.State==state)
            && (string.IsNullOrEmpty(author) || p.Author.Equals(author,StringComparison.OrdinalIgnoreCase))
            && (exact!=null ? p.Number==exact : string.IsNullOrEmpty(query) || ($"#{p.Number} {p.Title} {p.Author}").Contains(query,StringComparison.OrdinalIgnoreCase)))
            .ToArray();
        return new PullPage(filtered.Skip((page-1)*30).Take(30).ToArray(),filtered.Length,filtered.Length>page*30,
            items.Select(x=>x.Author).Where(x=>x.Length>0).Distinct().Order().ToArray());
    }

    private async Task<Entry> Get(string sha,int number,CancellationToken token)
    {
        var rows=await Read(sha,false,token);
        if (!rows.TryGetValue(number,out var item)) throw new ReviewException(404,"This pull request is no longer listed. Refresh the queue.");
        return item;
    }

    public async Task<string> Revision(string sha,int number,CancellationToken token)
    {
        var entry=await Get(sha,number,token);
        return entry.To ?? entry.Advertised ?? throw new ReviewException(404,"No Git revision available.");
    }

    internal async Task<(string From,string To)> CommitRange(string sha,int number,string head,CancellationToken token)
    {
        var entry=await Get(sha,number,token);
        if ((entry.To??entry.Advertised)!=head)
            throw new ReviewException(409,"PR changed. Refresh the review before reading its commits.");
        entry=Comparison(entry,token);
        if (entry.From==null || entry.To==null) throw new ReviewException(404,entry.Description);
        // Merged Git-ref reviews display the merge result, but only commits
        // introduced by its second parent belong in the PR commit list.
        return (entry.From,entry.Advertised??entry.To);
    }

    public async Task<PullCommitPage> Commits(string sha,int number,string head,int page,CancellationToken token)
    {
        var (from,to)=await CommitRange(sha,number,head,token);
        return CommitReview.PullHistory(git,from,to,page);
    }

    public async Task<string> VerifyCommit(string sha,int number,string head,string id,CancellationToken token)
    {
        var (from,to)=await CommitRange(sha,number,head,token);
        CommitReview.Resolve(git,to,id);
        if (git.IsAncestor(id,from)) throw new ReviewException(404,"This commit is outside the pull request.");
        return to;
    }

    public async Task<ReviewHead[]> OpenHeads(string sha,CancellationToken token)
    {
        var entries=await Read(sha,true,token);
        return entries.Values.Where(e=>e.Item.State=="open" && e.Advertised!=null)
            .OrderByDescending(e=>e.Item.Number).Select(e=>new ReviewHead(e.Item.Number,e.Advertised!)).ToArray();
    }

    public async Task<PullDetails> Details(string sha,int number,CancellationToken token)
    {
        var e=Comparison(await Get(sha,number,token),token);
        if (e.From==null || e.To==null)
            return new(e.Item,e.Description,e.Base,e.Head,e.Advertised??"",[],[],true,false);
        var files=CommitReview.FilesBetween(git,e.From,e.To,out bool truncated);
        return new(e.Item,e.Description,e.Base,e.Head,e.To,files,[],truncated,false,BaseSha:e.From);
    }

    public async Task<ReviewFile> File(string sha,int number,string head,string path,CancellationToken token)
    {
        string from=await ComparisonBase(sha,number,head,token);
        return CommitReview.PatchBetween(git,from,head,path);
    }

    internal async Task<string> ComparisonBase(string sha,int number,string head,CancellationToken token)
    {
        var e=await Get(sha,number,token);
        if (e.To!=head) throw new ReviewException(409,"The revision changed. Refresh the queue.");
        e=Comparison(e,token);
        if (e.From==null || e.To==null) throw new ReviewException(409,"The revision changed. Refresh the queue.");
        return e.From;
    }

    private async Task<Dictionary<int,Entry>> Read(string sha,bool refresh,CancellationToken token)
    {
        await gate.WaitAsync(token);
        try
        {
            if (cached is not { } catalog || refresh || catalog.Snapshot!=sha || DateTimeOffset.UtcNow>=catalog.Expires)
            {
                var (entries,limited)=demo ? (Demo(sha),false) : await ReadRefs(sha,token);
                catalog=new Catalog(sha,entries,limited,DateTimeOffset.UtcNow.AddSeconds(70));
                Volatile.Write(ref cached,catalog);
            }
            return catalog.Entries;
        }
        finally { gate.Release(); }
    }

    private Entry Comparison(Entry entry,CancellationToken token)
    {
        if (entry.CompareWith is null || entry.To is null) return entry;
        token.ThrowIfCancellationRequested();
        try
        {
            string common=git.Run("merge-base",entry.CompareWith,entry.To).Trim();
            return common==entry.To
                ? entry with { To=null,Description="The head is already contained in the default branch. GitHub API access is needed to identify the original comparison." }
                : entry with { From=common,Description="Compared with the local merge base of the default branch. The PR may target a different branch." };
        }
        catch (InvalidOperationException)
        {
            return entry with { To=null };
        }
    }

    private Dictionary<int,Entry> Demo(string sha)
    {
        Dictionary<int,Entry> result=[];
        var commits=git.History(sha);
        for (int i=0;i<Math.Min(3,commits.Length-1);i++)
        {
            var c=commits[i];
            var number=103-i;
            var item=new PullItem(number,c.Message,c.Author,i==2?"merged":"open",i==1,c.Date,"");
            result.Add(number,new(item,git.Resolve(commits[i+1].Sha),git.Resolve(c.Sha),
                "demo/change-"+number,"develop","Example review generated from the local Starfall history. No GitHub connection."));
        }
        return result;
    }

    private async Task<(Dictionary<int,Entry> Entries,bool Limited)> ReadRefs(string snapshot,CancellationToken token)
    {
        var info=new ProcessStartInfo("git") {
            WorkingDirectory=git.Root,UseShellExecute=false,CreateNoWindow=true,
            RedirectStandardInput=true,RedirectStandardOutput=true,RedirectStandardError=true
        };
        // Only contact the validated GitHub origin. No checkout, fetch or config changes.
        foreach (var arg in new[]{"-c","credential.interactive=false","ls-remote","--symref","origin","HEAD","refs/pull/*"})
            info.ArgumentList.Add(arg);
        info.Environment["GIT_TERMINAL_PROMPT"]="0";
        info.Environment["GCM_INTERACTIVE"]="never";
        info.Environment["GIT_SSH_COMMAND"]="ssh -o BatchMode=yes";
        using var proc=Process.Start(info)!;
        // The desktop launcher owns stdin for the lifetime of the backend.
        // A non-interactive Git child must not inherit that open pipe.
        proc.StandardInput.Close();
        using var timeout=CancellationTokenSource.CreateLinkedTokenSource(token);
        timeout.CancelAfter(TimeSpan.FromSeconds(18));
        var output=proc.StandardOutput.ReadToEndAsync(timeout.Token);
        var error=proc.StandardError.ReadToEndAsync(timeout.Token);
        try { await proc.WaitForExitAsync(timeout.Token); }
        catch (OperationCanceledException)
        {
            if (!proc.HasExited) proc.Kill(true);
            token.ThrowIfCancellationRequested();
            throw new ReviewException(504,"GitHub did not respond. Check the network or GitHub sign-in.");
        }
        await error;
        if (proc.ExitCode!=0) throw new ReviewException(502,"Git cannot read GitHub pull refs. Check repository access or sign in with gh auth login.");
        var heads=new Dictionary<int,string>();
        var mergeable=new HashSet<int>();
        string target=snapshot, branch="default branch";
        foreach (var line in (await output).Split('\n',StringSplitOptions.TrimEntries))
        {
            var pair=line.Split('\t');
            if (pair.Length!=2) continue;
            if (pair[0].StartsWith("ref: refs/heads/",StringComparison.Ordinal)) { branch=pair[0][16..];continue; }
            if (!Regex.IsMatch(pair[0],"^[a-f0-9]{40}$")) continue;
            if (pair[1]=="HEAD")
            {
                try { target=git.Resolve(pair[0]); }
                catch (InvalidOperationException) { /* remote objects may not have been fetched */ }
                continue;
            }
            var match=Regex.Match(pair[1],@"^refs/pull/(\d+)/(head|merge)$");
            if (!match.Success || !int.TryParse(match.Groups[1].Value,out var n)) continue;
            if (match.Groups[2].Value=="head") heads[n]=pair[0];
            else mergeable.Add(n);
        }
        if (heads.Count==0) return ([],false);
        var merged=new Dictionary<int,(string Parent,string Commit,string Head,string Title,string Date)>();
        var log=git.ReadNulFields("log","-z","--first-parent","--merges","--grep=^Merge pull request #","-n","3000",
            "--format=%H%x00%P%x00%s%x00%aI%x00%b",target,"--");
        foreach (var fields in log.Chunk(5))
        {
            token.ThrowIfCancellationRequested();
            if (fields.Length!=5) throw new IOException("Incomplete merge metadata.");
            var m=Regex.Match(fields[2].Value,@"^Merge pull request #(\d+) from (.+)$");
            var parents=fields[1].Value.Split(' ');
            if (!m.Success || parents.Length!=2 || !int.TryParse(m.Groups[1].Value,out var n)) continue;
            if (!heads.TryGetValue(n,out var hash) || hash!=parents[1]) continue;
            merged.TryAdd(n,(parents[0],fields[0].Value,m.Groups[2].Value,
                fields[4].Value.Trim().Split('\n')[0].TrimEnd('\r'),fields[3].Value));
        }

        var selected=heads.OrderByDescending(pair=>mergeable.Contains(pair.Key) && !merged.ContainsKey(pair.Key))
            .ThenByDescending(pair=>pair.Key).Take(CatalogLimit).ToArray();
        var metadata=ReadMetadata(selected.Select(pair=>pair.Value).Distinct().ToArray(),token);
        Dictionary<int,Entry> result=[];
        foreach (var (number,hash) in selected)
        {
            string? from=null,to=null,compareWith=null;
            string title=$"Pull request #{number}",date="",author="",head=hash[..8];
            string state=mergeable.Contains(number)?"open":"unknown";
            string description=MissingObjects;
            if (merged.TryGetValue(number,out var merge))
            {
                state="merged"; from=merge.Parent; to=merge.Commit; head=merge.Head; date=merge.Date;
                if (merge.Title.Length>0) title=merge.Title;
                description="Changes introduced by the merge compared with its first parent.";
            }
            if (metadata.TryGetValue(hash,out var details))
            {
                author=details.Author;
                if (date=="") date=details.Date;
                if (title==$"Pull request #{number}") title=details.Title;
                if (to==null)
                {
                    to=hash;
                    compareWith=target;
                }
            }
            var item=new PullItem(number,title,author,state,false,date,$"https://github.com/{repository}/pull/{number}");
            result.Add(number,new(item,from,to,head,branch,description,compareWith,hash));
        }
        return (result,heads.Count>CatalogLimit);
    }

    private Dictionary<string,(string Author,string Date,string Title)> ReadMetadata(string[] hashes,CancellationToken token)
    {
        var result=new Dictionary<string,(string Author,string Date,string Title)>(StringComparer.Ordinal);
        if (hashes.Length==0) return result;
        var rows=git.ReadNulFields(["log","-z","--no-walk=unsorted","--ignore-missing",
            "--format=%H%x00%an%x00%aI%x00%s",.. hashes,"--"]);
        foreach (var fields in rows.Chunk(4))
        {
            token.ThrowIfCancellationRequested();
            if (fields.Length!=4) throw new IOException("Incomplete pull request metadata.");
            result[fields[0].Value]=(fields[1].Value,fields[2].Value,fields[3].Value);
        }
        return result;
    }
}
