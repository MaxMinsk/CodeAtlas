using System.Text.Json;

static class AgentApi
{
    public static void Map(WebApplication app,GitSource git,IndexSession main,string session,Options options,AgentJournal journal,LocalReview review)
    {
        // Drop the local delta together with its primary snapshot when HEAD moves.
        var locals=new System.Runtime.CompilerServices.ConditionalWeakTable<CodeIndex,AgentWorktree>();
        AgentWorktree For(CodeIndex index)=>locals.GetValue(index,_=>new AgentWorktree(git,options));
        new LocalGraph(git,options,main,For,review).Map(app,session,journal);
        app.MapGet("/api/agent/status",()=>{
            var index=main.Current;
            return new {project=git.RepositoryKey,protocol=3,session,branch=main.Branch,sha=index?.Sha,
                main.Target,main.Busy,progress=main.Percent,ready=index!=null,failed=main.Failure!=null,
                cache=main.DiskStatus.State,summary=index==null?null:AgentQuery.Summary(index)};
        });
        app.MapPost("/api/agent/query",async Task<IResult>(HttpRequest request,string sha,CancellationToken token)=>{
            if(!LocalSession.Valid(request,session))return Results.StatusCode(403);
            if(request.ContentLength is null or >32768)return Results.StatusCode(413);
            var index=main.Current;
            if(index?.Sha!=sha)return Results.Conflict();
            using var metrics=new AgentMetrics(journal);
            try
            {
                var query=await request.ReadFromJsonAsync<AgentQuery>(token);
                if(query==null)return Results.BadRequest();
                metrics.Command(query.Command);
                if(!AgentQuery.Names.Contains(query.Command)||query.Snapshot!=null&&!query.Local)
                    throw new ArgumentException("Invalid graph command or snapshot.");
                if(query.Local){
                    var local=For(index);
                    return Results.Json(metrics.Result(await local.Query(query,index,"live",token)));
                }
                return Results.Json(metrics.Result(new {ok=true,sha,source="live",result=query.Run(index)}));
            }
            catch(ArgumentException error){metrics.Failure(error);return Results.Json(Failure(error),statusCode:400);}
            catch(Exception e) when(e is InvalidDataException or IOException or UnauthorizedAccessException or InvalidOperationException)
            {metrics.Failure(e);return Results.Json(new {ok=false,error=e.Message},statusCode:422);}
            catch(JsonException){return Results.BadRequest();}
        });
    }

    public static object Failure(ArgumentException error)=>new {ok=false,error=error.Message,
        candidates=(error as AgentQuery.Ambiguous)?.Matches,nextOffset=(error as AgentQuery.Ambiguous)?.NextOffset};
}
