using System.Text.Json.Nodes;

// Format the final CLI response. Pagination, graph traversal and live server
// contracts stay independent of the output format.
static class AgentTable
{
    public static bool Supports(string command)=>command is "check" or "changed-symbols" or "impact" or "impact-changes"
        or "search" or "outline" or "usages" or "implementations" or "calls" or "callers" or "trace" or "diagnostics";

    public static void Format(JsonObject reply)
    {
        reply.Remove("timings");
        reply.Remove("cliTimings");
        reply.Insert(1,"format","table-v1");
        var pathIds=new Dictionary<string,int>(StringComparer.Ordinal);
        var paths=new JsonArray();
        var result=reply["result"]!.AsObject();
        if(result["items"]!=null)Pack(result,"items");
        else if(result["path"]!=null)Pack(result,"path");
        else foreach(var (_,value) in result)
            if(value is JsonObject page&&page["items"]!=null)Pack(page,"items");
        if(paths.Count!=0)result.Insert(0,"paths",paths);

        void Pack(JsonObject page,string key)
        {
            if(page["symbol"]==null)page.Remove("symbol");
            var items=page[key]!.AsArray();
            if(items.Count==0||items[0] is not JsonObject)return;
            var rows=items.Select(item=>item!.AsObject()).ToArray();
            foreach(var row in rows){
                // Normalized members keep caller/test flags alongside a nested symbol.
                if(row["symbol"] is JsonObject member){
                    row.Remove("symbol");
                    foreach(var (name,value) in member)row["symbol."+name]=value?.DeepClone();
                }
            }
            // A page can mix types, methods and unavailable files. Take the
            // union of keys so a sparse first row cannot hide later fields.
            var keys=rows.SelectMany(row=>row.Select(p=>p.Key)).Distinct(StringComparer.Ordinal).ToArray();
            static bool IsPath(string name)=>name is "file" or "symbol.file" or "contractFile";
            page.Insert(0,"columns",new JsonArray(keys.Select(k=>(JsonNode?)(IsPath(k)?k+"Id":k)).ToArray()));
            items.Clear();
            foreach(var row in rows){
                var cells=new JsonArray();
                foreach(var name in keys){
                    row.Remove(name,out var value);
                    if(IsPath(name)&&value!=null){
                        string path=value.GetValue<string>();
                        if(pathIds.TryAdd(path,pathIds.Count))paths.Add(path);
                        value=pathIds[path];
                    }
                    cells.Add(value);
                }
                items.Add(cells);
            }
        }
    }
}
