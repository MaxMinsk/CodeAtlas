using System.Text.Json;

// Only local review can issue these requests. A token pins both sides of the
// comparison so symbol IDs from an older render cannot resolve in a newer one.
sealed class LocalGraph(GitSource git,Options options,IndexSession main,Func<CodeIndex,AgentWorktree> worktree,LocalReview review)
{
    sealed record Request(string Action,string Head,string View,string? Target=null,string? Snapshot=null,
        string? Path=null,int? Id=null,int Offset=0,bool Previous=false,string? ProgressId=null);
    sealed record Selection(string Token,string View,string Base,CodeIndex Head,AgentWorktree.Revision Revision);
    sealed record Work(string Phase,IndexSession? Job);
    readonly System.Collections.Concurrent.ConcurrentDictionary<string,Work> progress=new();
    readonly SemaphoreSlim gate=new(1);
    readonly LocalCheckout checkout=new(git);
    Selection? active;
    CodeIndex? baseline;
    string[]? paths;

    public void Map(WebApplication app,string session,AgentJournal journal)
    {
        app.MapPost("/api/local/graph",async Task<IResult>(HttpRequest request,CancellationToken token)=>{
            if(!LocalSession.Valid(request,session))return Results.StatusCode(403);
            if(request.ContentLength is null or >32768)return Results.StatusCode(413);
            try{
                var r=await request.ReadFromJsonAsync<Request>(token);
                if(r==null||r.View is not ("all" or "branch" or "staged" or "unstaged" or "reviewed"))return Results.BadRequest();
                // Progress cannot wait for the preparation lock it reports on.
                if(r.Action=="progress"){
                    if(r.ProgressId==null||!progress.TryGetValue(r.ProgressId,out var work))
                        return Results.Ok(new {phase="Waiting for local index"});
                    var stage=work.Job?.ProgressStage;
                    return Results.Ok(new {work.Phase,stage=stage?.Label,done=stage?.Done,total=stage?.Total,
                        percent=stage is {Total:>0}?work.Job?.Percent:null});
                }
                using var metrics=r.Action is "prepare" or "impact"?new AgentMetrics(journal):null;
                metrics?.Review(r.Action=="prepare");
                string? id=null;
                if(r.Action=="prepare"&&r.ProgressId is {} key){
                    if(!Guid.TryParseExact(key,"N",out _)||!progress.TryAdd(key,new("Waiting for local index",null)))
                        return Results.BadRequest();
                    id=key;
                }
                void Report(string phase,IndexSession? job=null){
                    if(id!=null)progress[id]=new(phase,job);
                }
                bool entered=false;
                try{
                    using(AgentMetrics.Measure(AgentMetrics.Stage.Wait))await gate.WaitAsync(token);
                    entered=true;
                    var response=await Handle(r,token,Report);
                    metrics?.Complete(response is not IStatusCodeHttpResult {StatusCode:>=400});
                    return response;
                }
                catch(Exception e){metrics?.Failure(e);throw;}
                finally{
                    if(id!=null)progress.TryRemove(id,out _);
                    if(entered)gate.Release();
                }
            }
            catch(JsonException){return Results.BadRequest();}
            catch(Exception e) when(e is InvalidDataException or IOException or ArgumentException or InvalidOperationException or UnauthorizedAccessException){
                return Results.Json(new {error=e.Message},statusCode:422);
            }
        });
    }

    (CodeIndex Index,string? Cache) Load(string sha,CancellationToken token,Action<string,IndexSession?>? report=null){
        var primary=main.Current;
        if(primary?.Sha==sha)return (primary,null);
        if(active?.Head.Sha==sha)return (active.Head,null);
        // A committed HEAD needs a dense graph of its own. A parentless
        // review bypasses the store and leaves local deltas without a key.
        var job=new IndexSession(git,options,sha,"local","local");
        report?.Invoke("HEAD",job);
        job.Publish(sha,primary,token);
        return (job.Current??throw new IOException("Could not index the comparison revision."),job.DiskStatus.State);
    }

    async Task<IResult> Handle(Request r,CancellationToken token,Action<string,IndexSession?> report)
    {
        static IResult Stale()=>Results.Conflict(new {error="Local snapshot changed. Refresh Changes."});
        if(r.Action=="prepare"){
            report("Checking checkout",null);
            if(await checkout.Head(token)!=r.Head)return Stale();
            string basis=r.View=="reviewed"?r.Target??"":await checkout.Basis(r.Head,r.View,r.Target,token);
            report("Project index",main);
            using(AgentMetrics.Measure(AgentMetrics.Stage.Wait)){
                while(main.Current?.Sha!=r.Head&&main.Target==r.Head&&main.Busy)
                    await Task.Delay(250,token);
            }
            var (head,headCache)=Load(r.Head,token,report);
            report("Waiting for worktree",null);
            var revision=await worktree(head).Prepare(head,token,r.View=="staged",progress:report);
            if(active?.Revision.Index!=revision.Index||active.View!=r.View||active.Base!=basis||r.View=="unstaged"){
                active=new(Guid.NewGuid().ToString("N"),r.View,basis,head,revision);
                baseline=null;
                paths=null;
            }
            return Results.Ok(new {snapshot=active.Token,sha=revision.Index.Sha,revision.Cache,basis,
                fileWork=revision.Index.FileWork(revision.Cache),headWork=headCache==null?null:head.FileWork(headCache),
                timings=AgentMetrics.PrepareTimings()});
        }
        if(active is not {} view||view.Token!=r.Snapshot||view.Head.Sha!=r.Head||view.View!=r.View)return Stale();
        if(r.Action=="impact"){
            if(baseline==null){
                if(git.Resolve("HEAD")!=r.Head)return Stale();
                IEnumerable<string> changed=view.Revision.Paths;
                CodeIndex prior;
                if(r.View=="reviewed"){
                    var state=await checkout.Current(token);
                    var saved=review.SavedSources(state.Branch,view.Base);
                    if(saved==null||state.Head!=r.Head)return Stale();
                    prior=Load(saved.Head,token).Index;
                    if(saved.Id!=saved.Head){
                        var reader=new GitSource(git.Root){Worktree=saved,DesktopStop=token};
                        var job=new IndexSession(reader,options,saved.Id,"last review","local",true);
                        job.Publish(saved.Id,prior,token);
                        prior=job.Current??throw new IOException("Could not restore the last review.");
                    }
                    changed=changed.Union(saved.Paths);
                    if(saved.Head!=r.Head)changed=changed.Union(git.ChangedPaths(saved.Head,r.Head));
                }else if(r.View=="unstaged"){
                    var staged=await worktree(view.Head).Prepare(view.Head,token,true);
                    prior=staged.Index;
                    changed=changed.Union(staged.Paths);
                }else{
                    prior=Load(view.Base,token).Index;
                    if(view.Base!=r.Head)changed=changed.Union(git.ChangedPaths(view.Base,r.Head));
                }
                paths=changed.Where(p=>!prior.Files.TryGetValue(p,out var a)||!view.Revision.Index.Files.TryGetValue(p,out var b)||
                    !a.Lines.SequenceEqual(b.Lines)).ToArray();
                baseline=prior;
            }
            var query=new AgentQuery("impact-changes",Depth:3,Limit:50,Offset:r.Offset);
            return Results.Ok(query.Run(view.Revision.Index,baseline,paths,options));
        }
        var data=r.Previous?baseline:view.Revision.Index;
        if(data==null)return Stale();
        if(r.Action=="symbol"&&r.Id is int id&&(uint)id<data.Symbols.Count)return Results.Ok(data.Symbol(id));
        if(r.Action=="file"&&r.Path!=null&&data.Files.TryGetValue(r.Path,out var file)){
            var tokens=data.Tokens(file);
            var signatures=new Dictionary<int,string>();
            foreach(var row in tokens)
                if(row!=null)foreach(var piece in row)
                    if(piece is {Style:"method",Hint:>0,Id:int method}&&file.Hints[piece.Hint-1].Signature==null)
                        signatures.TryAdd(method,data.Symbols[method].Signature);
            return Results.Ok(new {file.Path,file.Lines,file.Hints,signatures,tokens});
        }
        return Results.NotFound(new {error="No indexed C# source for this location."});
    }
}
