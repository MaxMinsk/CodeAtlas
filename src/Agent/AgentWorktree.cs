// One local revision per server. The primary snapshot and active PRs stay independent.
sealed class AgentWorktree(GitSource git,Options options)
{
    readonly SemaphoreSlim gate=new(1);
    CodeIndex? current;
    public record Revision(CodeIndex Index,WorktreeSnapshot Tree,string Cache);
    public async Task<object> Query(AgentQuery query,CodeIndex head,string source,CancellationToken token)
    {
        var (index,snapshot,cache)=await Prepare(head,token);
        return new {ok=true,sha=head.Sha,source,local=true,snapshot=snapshot.Id,cache,
            changedFiles=snapshot.Paths.Count(),overlay=index!=head&&index.IsOverlay,
            incremental=index==head?null:index.Incremental,
            result=query.Run(index,head,snapshot.Paths,options)};
    }
    public async Task<Revision> Prepare(CodeIndex head,CancellationToken token,bool staged=false)
    {
        await gate.WaitAsync(token);
        try{
            var snapshot=await WorktreeSnapshot.Capture(git,options,head.Sha,token,staged);
            string cache;
            CodeIndex index;
            if(snapshot.Id==head.Sha){index=head;cache="clean";}
            else if(current?.Sha==snapshot.Id){index=current;cache="memory";}
            else{
                var reader=new GitSource(git.Root){Worktree=snapshot,DesktopStop=token};
                var job=new IndexSession(reader,options,snapshot.Id,"worktree","local",true);
                job.Publish(snapshot.Id,head,token);
                index=job.Current??throw new IOException("Local index not available.");
                cache=job.DiskStatus.State;
                var check=await WorktreeSnapshot.Capture(git,options,head.Sha,token,staged);
                if(check.Id!=snapshot.Id)throw new IOException("Local files changed during indexing. Retry the query.");
            }
            current=index;
            return new(index,snapshot,cache);
        }
        finally{gate.Release();}
    }
}
