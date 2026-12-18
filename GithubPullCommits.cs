using System.Text.Json;
using Microsoft.Extensions.Caching.Memory;

internal sealed partial class GithubReviews
{
    // One provider per account and repository. Only cache the membership
    // proof for an exact PR/base/head triple, never permissions or patches.
    private readonly MemoryCache members=new(new MemoryCacheOptions { SizeLimit=4096 });
    private readonly MemoryCache mergedByCommit=new(new MemoryCacheOptions { SizeLimit=1024 });

    // GitHub may also return open PRs for commits outside the default branch.
    // Cache associations only on this account's provider, never the review body.
    public async Task<int?> MergedPull(string id,CancellationToken token)
    {
        if (mergedByCommit.TryGetValue(id,out int cached)) return cached==0 ? null : cached;
        var result=await Request(repositoryPath+"/commits/"+id+"/pulls?per_page=100",token);
        if (result.Body.ValueKind!=JsonValueKind.Array)
            throw new ReviewException(502,"Invalid pull request associations.");
        var number=result.Body.EnumerateArray()
            .Where(p=>Number(p,"number")>0 && !string.IsNullOrEmpty(OptionalText(p,"merged_at")) &&
                string.Equals(Text(Child(Child(p,"base"),"repo"),"full_name"),repository,StringComparison.OrdinalIgnoreCase))
            .OrderByDescending(p=>Text(p,"merge_commit_sha")==id)
            .ThenBy(p=>Text(p,"merged_at"),StringComparer.Ordinal)
            .ThenBy(p=>Number(p,"number"))
            .Select(p=>Number(p,"number")).FirstOrDefault();
        mergedByCommit.Set(id,number,new MemoryCacheEntryOptions().SetSize(1)
            .SetAbsoluteExpiration(TimeSpan.FromMinutes(number==0?1:30)));
        return number==0 ? null : number;
    }
    private const int PullCommitLimit=250;
    private const int CommitPages=(PullCommitLimit+PullCommitPage.Size-1)/PullCommitPage.Size;

    private async Task<(string Base,int Count)> ReadPullRange(int number,string head,CancellationToken token)
    {
        var pull=(await Request(PullPath(number),token)).Body;
        if (Text(Child(pull,"head"),"sha")!=head) throw PullChanged();
        return (Text(Child(pull,"base"),"sha"),Number(pull,"commits"));
    }

    private static ReviewException PullChanged() =>
        new(409,"The PR changed while reading its commits. Refresh the review.");

    internal async Task<(string? Exclude,IReadOnlySet<string>? Members)> FileRange(
        int number,string head,GitSource git,ReviewIndex revisions,CancellationToken token)
    {
        var range=await ReadPullRange(number,head,token);
        await revisions.EnsureHistoryObjects(head,number,this,token);
        // After a merge, base..head can be empty. A local clone may also be
        // behind the target branch. In either case use GitHub's membership
        // instead of guessing which commits are part of this review.
        if (IsSha(range.Base))
        {
            try
            {
                if (git.Resolve(range.Base)==range.Base && !git.IsAncestor(head,range.Base))
                    return (range.Base,null);
            }
            catch (InvalidOperationException) { }
        }
        var commits=new List<PullCommit>();
        for (int page=1;page<=CommitPages;page++)
        {
            var result=await CommitPage(number,page,range.Count,token);
            commits.AddRange(result.Items);
            if (result.Truncated) throw new ReviewException(409,"Update your local target branch to read history for this large PR.");
            if (!result.More) break;
        }
        if (range!=await ReadPullRange(number,head,token)) throw PullChanged();
        string? parent=null;
        if (commits.Count>0)
        {
            try { parent=git.Resolve(commits[0].Sha+"^"); }
            catch (InvalidOperationException) { /* Initial commit. */ }
        }
        Remember(number,head,range.Base,commits);
        return (parent,commits.Select(c=>c.Sha).ToHashSet());
    }

    private PullCommit ParseCommit(JsonElement value)
    {
        string sha=Text(value,"sha");
        if (!IsSha(sha)) throw new ReviewException(502,"GitHub returned an invalid commit.");
        var user=Child(value,"author");
        var commit=Child(value,"commit");
        var author=Child(commit,"author");
        return new(sha,OptionalText(user,"login")??Text(author,"name"),Text(author,"date"),
            Text(commit,"message"),avatars?.Observe(user));
    }

    private async Task<PullCommitPage> CommitPage(int number,int page,int count,CancellationToken token)
    {
        var response=await Request(PagePath(PullPath(number)+"/commits",page),token);
        if (response.Body.ValueKind!=JsonValueKind.Array)
            throw new ReviewException(502,"GitHub did not return the commits for this pull request.");
        var items=response.Body.EnumerateArray().Select(ParseCommit).ToArray();
        bool more=response.More && page<CommitPages;
        return new(items,more,!more && (response.More || count>(page-1)*PullCommitPage.Size+items.Length));
    }

    private void Remember(int number,string head,string basis,IEnumerable<PullCommit> commits)
    {
        if (!IsSha(basis)) return;
        foreach (var commit in commits)
            members.Set((number,head,basis,commit.Sha),true,new MemoryCacheEntryOptions()
                .SetSize(1).SetAbsoluteExpiration(TimeSpan.FromMinutes(5)));
    }

    public async Task<PullCommitPage> Commits(int number,string head,int page,CancellationToken token)
    {
        if (page>CommitPages) throw new ReviewException(400,"GitHub lists up to 250 commits per PR.");
        var range=await ReadPullRange(number,head,token);
        var result=await CommitPage(number,page,range.Count,token);
        if (range!=await ReadPullRange(number,head,token)) throw PullChanged();
        Remember(number,head,range.Base,result.Items);
        return result;
    }

    public async Task<(string Base,int Count)> VerifyCommit(int number,string head,string id,CancellationToken token)
    {
        var range=await ReadPullRange(number,head,token);
        if (members.TryGetValue((number,head,range.Base,id),out _)) return range;
        // A shared link or a server restart can bypass the list endpoint.
        // Never trust the client to name a commit from this PR.
        var rows=new List<PullCommit>();
        for (int page=1; page<=CommitPages; page++)
        {
            var result=await CommitPage(number,page,range.Count,token);
            rows.AddRange(result.Items);
            if (!result.More || result.Items.Any(c=>c.Sha==id)) break;
        }
        if (range!=await ReadPullRange(number,head,token)) throw PullChanged();
        Remember(number,head,range.Base,rows);
        if (!rows.Any(c=>c.Sha==id)) throw new ReviewException(404,"This commit is not listed in the pull request.");
        return range;
    }

    public async Task<CommitDetails> PullCommitDetails(int number,string head,string id,CancellationToken token)
    {
        var range=await VerifyCommit(number,head,id,token);
        string endpoint=repositoryPath+"/commits/"+id;
        var response=await Request(endpoint,token);
        var commit=ParseCommit(response.Body);
        var parents=Child(response.Body,"parents");
        string? parent=parents.ValueKind==JsonValueKind.Array && parents.GetArrayLength()>0
            ? Text(parents[0],"sha") : null;
        var files=new List<ReviewFile>();
        for (int page=1;;page++)
        {
            if (Text(response.Body,"sha")!=id || Child(response.Body,"files") is not {ValueKind:JsonValueKind.Array} pageFiles)
                throw new ReviewException(502,"GitHub returned an incomplete commit response.");
            files.AddRange(pageFiles.EnumerateArray().Select(ParseFile));
            if (!response.More || page==FilePageLimit) break;
            response=await Request(FormattableString.Invariant($"{endpoint}?page={page+1}"),token);
        }
        if (range!=await ReadPullRange(number,head,token)) throw PullChanged();
        RememberSourceFiles(number,head,id,parent,files);
        return new(id,commit.Author,commit.Date,commit.Message,parent,files.ToArray(),
            response.More || files.Any(f=>f.Truncated),commit.AvatarId);
    }
}
