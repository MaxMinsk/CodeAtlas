// One working copy and one Git index per HEAD. Inspecting staged changes
// must never replace a pinned working copy.
sealed class AgentWorktree(GitSource git,Options options)
{
    readonly SemaphoreSlim gate=new(1);
    Revision? current,stagedRevision;
    public record Revision(CodeIndex Index,IReadOnlyList<string> Paths,string Cache);
    public async Task<object> Query(AgentQuery query,CodeIndex head,string source,CancellationToken token)
    {
        var (index,paths,cache)=await Prepare(head,token,pinned:query.Snapshot);
        return new {ok=true,sha=head.Sha,source,local=true,snapshot=index.Sha,cache,
            pinned=query.Snapshot!=null,freshnessChecked=query.Snapshot==null,
            snapshotInputs=paths.Count,changedSources=paths.Count(options.Accepts),
            changedFiles=paths.Count,overlay=index!=head&&index.IsOverlay,
            incremental=index==head?null:index.Incremental,
            result=query.Run(index,head,paths,options)};
    }
    public async Task<Revision> Prepare(CodeIndex head,CancellationToken token,bool staged=false,string? pinned=null,
        Action<string,IndexSession?>? progress=null)
    {
        using(AgentMetrics.Measure(AgentMetrics.Stage.Wait))await gate.WaitAsync(token);
        Revision Report(Revision revision){
            AgentMetrics.Local(revision.Index,revision.Cache,revision.Paths.Count,revision.Paths.Count(options.Accepts),pinned!=null);
            return revision;
        }
        try{
            if(pinned!=null){
                if(current?.Index.Sha!=pinned)throw new IOException("Snapshot unavailable. Run index --local again.");
                return Report(current with {Cache="pinned"});
            }
            progress?.Invoke("Reading local edits",null);
            var snapshot=await WorktreeSnapshot.Capture(git,options,head.Sha,token,staged);
            var previous=staged?stagedRevision:current;
            string cache;
            CodeIndex index;
            if(snapshot.Id==head.Sha){index=head;cache="clean";}
            else if(previous?.Index.Sha==snapshot.Id){index=previous.Index;cache="memory";}
            else{
                var reader=new GitSource(git.Root){Worktree=snapshot,DesktopStop=token};
                var job=new IndexSession(reader,options,snapshot.Id,"worktree","local",true);
                progress?.Invoke("Local edits",job);
                job.Publish(snapshot.Id,head,token);
                index=job.Current??throw new IOException("Local index not available.");
                cache=job.DiskStatus.State;
                progress?.Invoke("Verifying local edits",null);
                var check=await WorktreeSnapshot.Capture(git,options,head.Sha,token,staged);
                if(check.Id!=snapshot.Id)throw new IOException("Local files changed during indexing. Retry the query.");
            }
            var revision=new Revision(index,snapshot.Paths.ToArray(),cache);
            if(staged)stagedRevision=revision;
            else current=revision;
            return Report(revision);
        }
        finally{gate.Release();}
    }
}
