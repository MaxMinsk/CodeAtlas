// Reverse the indexed Roslyn implementation edges once per immutable snapshot.
// IDs on borrowed entries are relative to the parent until Implementation maps them.
sealed partial class CodeIndex
{
    readonly object contractLock=new();
    Dictionary<int,HashSet<int>>? contracts;
    internal IEnumerable<int> Contracts(int id)
    {
        lock(contractLock){
            if(contracts==null){
                var map=new Dictionary<int,HashSet<int>>();
                for(int i=0;i<Symbols.Count;i++){
                    var s=Symbols[i];
                    if(s.Kind is not ("Method" or "Property" or "Event")||s.Implementations.Count==0)continue;
                    foreach(var raw in s.Implementations){
                        var hit=overlay?.Shared(s)==true?Implementation(raw):raw;
                        if(hit.Id is not int target)continue;
                        if(!map.TryGetValue(target,out var set))map[target]=set=[];
                        set.Add(i);
                    }
                }
                contracts=map;
            }
            return contracts.TryGetValue(id,out var ids)?ids:[];
        }
    }
}

sealed partial record AgentQuery
{
    static IEnumerable<int> Parents(CodeIndex index,SymbolEntry s,Action<string> warn)
    {
        if(s.Kind is "Method" or "Constructor"){
            foreach(var (caller,_) in Neighbors(index,s,false))yield return caller.Id;
            yield break;
        }
        // Properties and fields are references, not call edges. Use the recorded
        // containing member when unambiguous, never a match on the property name.
        foreach(var refs in s.Usages.GroupBy(h=>h.File)){
            if(!index.Files.TryGetValue(refs.Key,out var source))continue;
            var owners=refs.Select(h=>h.Label).ToHashSet(StringComparer.Ordinal);
            foreach(var group in index.MemberIds(source).Where(id=>index.Symbols[id].Kind is "Method" or "Constructor" or "Property")
                .GroupBy(id=>index.Symbols[id].Signature))
                if(owners.Contains(group.Key)&&group.Count()==1){
                    owners.Remove(group.Key);
                    yield return group.First();
                }
            if(owners.Count>0)warn("Some references have no unambiguous enclosing member. Inspect usages.");
        }
    }

    sealed record Possible(string File,int Line,int Column,string Name,string Signature,string Revision,
        string Relationship,string Contract,string ContractFile,int ContractLine,int Depth,bool Test);
    sealed record Contract(string Signature,string File,int Line,int Column,string Revision,int Implementations,int References);
    sealed class Dispatch
    {
        public readonly List<Contract> Contracts=[];
        public readonly List<Possible> Consumers=[];
        public readonly SortedSet<string> Files=new(StringComparer.Ordinal);
        public bool Truncated;
        public void Expand(CodeIndex index,IEnumerable<(int Id,int Distance)> direct,string revision,int depth,
            Action<string> warn,Func<SymbolEntry,bool>? test=null)
        {
            const int cap=5000;
            var seen=new HashSet<int>();
            var expanded=new HashSet<int>();
            var queue=new Queue<(int Id,int Distance,SymbolEntry? Via)>();
            foreach(var (id,distance) in direct)
                if(distance<depth)queue.Enqueue((id,distance,null));
            // Contract steps preserve distance. Only crossing a reference consumes a hop.
            while(queue.TryDequeue(out var step)){
                if(step.Distance>=depth)continue;
                if(step.Via!=null)Visit(index.Symbol(step.Id),step.Via,step.Distance);
                foreach(int id in index.Contracts(step.Id)){
                    if(!expanded.Add(id))continue;
                    if(expanded.Count>cap){Truncated=true;break;}
                    var contract=index.Symbol(id);
                    var d=contract.Declaration;
                    Contracts.Add(new(Clip(contract.Signature),d.File,d.Line,d.Column,revision,contract.Implementations.Count,contract.Usages.Count));
                    foreach(var usage in contract.Usages)Files.Add(usage.File);
                    Visit(contract,contract,step.Distance);
                    if(Truncated)break;
                }
                if(Truncated){warn("Possible interface consumers limited to 5,000 per revision.");break;}
            }
            void Visit(SymbolEntry target,SymbolEntry via,int distance){
                foreach(int caller in Parents(index,target,warn)){
                    if(!seen.Add(caller))continue;
                    if(seen.Count>cap){Truncated=true;break;}
                    var s=index.Symbol(caller);
                    var d=s.Declaration;
                    Consumers.Add(new(d.File,d.Line,d.Column,s.Name,Clip(s.Signature),revision,"possibleViaInterface",
                        Clip(via.Signature),via.Declaration.File,via.Declaration.Line,distance+1,test?.Invoke(s)??false));
                    Files.Add(d.File);
                    if(distance+1<depth)queue.Enqueue((caller,distance+1,via));
                }
            }
        }
    }
}
