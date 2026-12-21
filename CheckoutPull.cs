// Pull is the only Code action that can change the user's checkout. Never
// derive a target from a PR, a saved remote snapshot or a request-supplied URL.
sealed class CheckoutPull(GitSource git,Options options,IndexSession main,SemaphoreSlim gate,Action wake,CancellationToken shutdown)
{
    public record Request(string Branch,string Sha,string? Upstream=null);
    sealed record Plan(string Branch,string Sha,string Remote,string Source,string Tracking)
    {
        public string Upstream=>Tracking["refs/remotes/".Length..];
    }
    readonly LocalCheckout local=new(git);
    static IResult Error(string error)=>Results.Conflict(new {error});
    public void Map(WebApplication app,string session)
    {
        app.MapPost("/api/branches/pull",async Task<IResult>(HttpRequest request,Request input)=>{
            if(!LocalSession.Valid(request,session)||options.Demo||options.Offline)return Results.StatusCode(403);
            if(!await gate.WaitAsync(0))return Error("A fetch or pull is already running.");
            try
            {
                var plan=await Check(input);
                if(input.Upstream==null)return Results.Ok(new {plan.Branch,plan.Sha,plan.Upstream});
                if(plan.Upstream!=input.Upstream)return Error("The upstream changed. Check the branch again.");
                try { await git.FetchUpstream(plan.Remote,plan.Source,plan.Tracking,shutdown); }
                catch(Exception e) when(e is OperationCanceledException or InvalidOperationException or IOException)
                {return Error("Could not fetch the upstream. Check network access and Git credentials.");}
                if(plan.Remote=="origin")main.ReportFetch(null);
                var target=git.Resolve(plan.Tracking);
                if(plan!=await Check(input))return Error("The checkout changed during fetch. Review the current branch.");
                if(target==plan.Sha)return Results.Ok(new {result="current",sha=plan.Sha});
                if(git.IsAncestor(target,plan.Sha))return Results.Ok(new {result="ahead",sha=plan.Sha});
                if(!git.IsAncestor(plan.Sha,target))return Error("The branches diverged. Resolve this in Git. No merge or rebase was performed.");
                if(plan!=await Check(input))return Error("The checkout changed. Review the current branch.");
                // Use the verified object ID. Disable hooks, auto-stashing and recursive submodule updates.
                // Once Git starts writing, let it finish even if the browser disconnects.
                string hooks=OperatingSystem.IsWindows()?"NUL":"/dev/null";
                var info=git.LocalReadInfo("-c","core.hooksPath="+hooks,"-c","submodule.recurse=false",
                    "merge","--ff-only","--no-autostash","--no-edit","--no-squash","--no-overwrite-ignore",target);
                using var process=System.Diagnostics.Process.Start(info)!;
                process.StandardInput.Close();
                await Task.WhenAll(process.StandardOutput.BaseStream.CopyToAsync(Stream.Null),
                    process.StandardError.BaseStream.CopyToAsync(Stream.Null),process.WaitForExitAsync());
                if(process.ExitCode!=0)return Error("Git stopped the fast-forward. Check your local files and Git status.");
                wake();
                return Results.Ok(new {result="updated",sha=target});
            }
            catch(InvalidDataException e){return Error(e.Message);}
            catch(Exception e) when(e is IOException or InvalidOperationException or UnauthorizedAccessException or OperationCanceledException)
            {return Error("Git could not verify this checkout. Refresh the project and check Git status.");}
            finally {gate.Release();}
        });
    }

    async Task<Plan> Check(Request request)
    {
        var current=await local.Current(shutdown);
        if(main.Current?.Sha==request.Sha&&main.Branch=="HEAD"&&main.Busy)
            throw new InvalidDataException("Wait for the current checkout to finish indexing.");
        if(current.Head!=request.Sha||current.Branch!=request.Branch||current.Branch.StartsWith("detached@"))
            throw new InvalidDataException("The checkout differs from the open snapshot. Refresh before pulling.");
        var branch="refs/heads/"+current.Branch;
        var fields=(await local.Read(shutdown,["for-each-ref","--format=%(refname)%00%(upstream:remotename)%00%(upstream:remoteref)%00%(upstream)%00%(objectname)","--",branch]))
            .TrimEnd('\n','\r').Split('\0');
        if(fields.Length!=5||fields[0]!=branch||fields[4]!=request.Sha)throw new InvalidDataException("This is not the checked-out local branch.");
        var remote=fields[1];
        if(remote is "" or "."||remote.StartsWith('-')||!fields[2].StartsWith("refs/heads/",StringComparison.Ordinal)||
            !fields[3].StartsWith("refs/remotes/"+remote+"/",StringComparison.Ordinal))
            throw new InvalidDataException("No remote upstream is configured for this branch. Set its upstream in Git first.");
        var alias=await local.Read(shutdown,["for-each-ref","--format=%(symref)","--",fields[3]]);
        if(!string.IsNullOrWhiteSpace(alias))throw new InvalidDataException("Pull requires a direct remote-tracking ref.");
        var metadata=(await local.Read(shutdown,["rev-parse","--absolute-git-dir"])).TrimEnd('\n','\r');
        foreach(var name in new[]{"MERGE_HEAD","CHERRY_PICK_HEAD","REVERT_HEAD","rebase-merge","rebase-apply","sequencer","BISECT_START","index.lock"})
            if(Path.Exists(Path.Join(metadata,name)))throw new InvalidDataException("Finish the current Git operation before pulling.");
        if((await local.Read(shutdown,["status","--porcelain=v1","--untracked-files=normal","--ignore-submodules=none"])).Length!=0)
            throw new InvalidDataException("This checkout has local changes. Review them in Local changes and commit or stash them in Git first.");
        return new(current.Branch,current.Head,remote,fields[2],fields[3]);
    }
}
