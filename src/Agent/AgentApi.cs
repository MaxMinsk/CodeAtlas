using System.Text.Json;

static class AgentApi
{
    public static void Map(WebApplication app,GitSource git,IndexSession main,string session,Options options)
    {
        // Drop the local delta together with its primary snapshot when HEAD moves.
        var locals=new System.Runtime.CompilerServices.ConditionalWeakTable<CodeIndex,AgentWorktree>();
        AgentWorktree For(CodeIndex index)=>locals.GetValue(index,_=>new AgentWorktree(git,options));
        new LocalGraph(git,options,main,For).Map(app,session);
        app.MapGet("/api/agent/status",()=>{
            var index=main.Current;
            return new {project=git.RepositoryKey,protocol=2,session,branch=main.Branch,sha=index?.Sha,
                main.Target,main.Busy,progress=main.Percent,ready=index!=null,failed=main.Failure!=null,
                cache=main.DiskStatus.State,summary=index==null?null:AgentQuery.Summary(index)};
        });
        app.MapPost("/api/agent/query",async Task<IResult>(HttpRequest request,string sha,CancellationToken token)=>{
            if(!LocalSession.Valid(request,session))return Results.StatusCode(403);
            if(request.ContentLength is null or >32768)return Results.StatusCode(413);
            var index=main.Current;
            if(index?.Sha!=sha)return Results.Conflict();
            try
            {
                var query=await request.ReadFromJsonAsync<AgentQuery>(token);
                if(query==null)return Results.BadRequest();
                if(query.Local){
                    var local=For(index);
                    return Results.Json(await local.Query(query,index,"live",token));
                }
                return Results.Json(new {ok=true,sha,source="live",result=query.Run(index)});
            }
            catch(ArgumentException error){return Results.Json(Failure(error),statusCode:400);}
            catch(Exception e) when(e is InvalidDataException or IOException or UnauthorizedAccessException or InvalidOperationException)
            {return Results.Json(new {ok=false,error=e.Message},statusCode:422);}
            catch(JsonException){return Results.BadRequest();}
        });
    }

    public static object Failure(ArgumentException error)=>new {ok=false,error=error.Message,
        candidates=(error as AgentQuery.Ambiguous)?.Matches};
}
