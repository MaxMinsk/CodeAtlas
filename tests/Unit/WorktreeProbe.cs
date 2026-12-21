// Compare a worktree delta and its disk restore against an independent clean
// checkout committed with exactly the same edits. Neither checkout is modified.
internal static class WorktreeProbe
{
    public static async Task Run(string path,string reference)
    {
        var cache=Directory.CreateTempSubdirectory("atlas-parity-");
        try{
            var repo=GitSource.OpenDirectory(path);
            var other=GitSource.OpenDirectory(reference);
            var head=repo.Resolve("HEAD");
            var sha=other.Resolve("HEAD");
            var settings=Options.Parse(["--repo",repo.Root,"--unity-auto","--offline","--cache-dir",cache.FullName]);
            var parent=new IndexSession(repo,settings,head,"HEAD","test");
            parent.Publish(head);
            var snapshot=await WorktreeSnapshot.Capture(repo,settings,head,default);
            var reader=new GitSource(repo.Root){Worktree=snapshot};
            var primaryDigest=IndexProbe.Digest(parent.Current!);
            var full=new IndexSession(other,Options.Parse(["--repo",other.Root,"--unity-auto","--no-cache","--offline"]),sha,"reference","test");
            full.Publish(sha);
            for(int run=0;run<2;run++){
                var job=new IndexSession(reader,settings,snapshot.Id,"local","test",true);
                job.Publish(snapshot.Id,parent.Current);
                if(run==1&&job.DiskStatus.State!="hit")throw new Exception("Delta was not restored.");
                Verify(full.Current!,job.Current!);
            }
            if(primaryDigest!=IndexProbe.Digest(parent.Current!))throw new Exception("Base graph mutated.");
        }
        finally{cache.Delete(true);}
    }

    static void Verify(CodeIndex full,CodeIndex actual)
    {
        if(actual.References!=full.References||actual.Errors!=full.Errors||actual.Skipped!=full.Skipped||
            actual.Symbols.Count!=full.Symbols.Count||actual.Files.Count!=full.Files.Count)
            throw new Exception("Different graph totals.");
        long calls=0,implementations=0,usages=0;
        static bool Same(List<Hit> a,List<Hit> b){
            static IEnumerable<Hit> Sort(List<Hit> hits)=>hits.OrderBy(h=>h.File,StringComparer.Ordinal)
                .ThenBy(h=>h.Line).ThenBy(h=>h.Column).ThenBy(h=>h.Id);
            return a.SequenceEqual(b)||Sort(a).SequenceEqual(Sort(b));
        }
        foreach(var s in full.Symbols){
            var match=actual.Symbol(s.Id);
            if(match.Id!=s.Id||match.Signature!=s.Signature||match.Declaration!=s.Declaration||
                !Same(match.Usages,s.Usages)||!Same(match.Calls,s.Calls)||!Same(match.Implementations,s.Implementations))
                throw new Exception("Different edges for "+s.Signature+" at "+s.Declaration.File+":"+s.Declaration.Line);
            calls+=s.Calls.Count;
            implementations+=s.Implementations.Count;
            usages+=s.Usages.Count;
        }
        foreach(var (path,file) in full.Files){
            var candidate=actual.Files[path];
            var tokens=actual.Tokens(candidate);
            if(!full.MemberIds(file).SequenceEqual(actual.MemberIds(candidate))||!file.Lines.SequenceEqual(candidate.Lines)||
                file.Tokens.Where((row,i)=>!row.AsSpan().SequenceEqual(tokens[i])).Any())
                throw new Exception("Different source or symbols at "+path);
        }
        Console.WriteLine($"PASS {actual.Incremental?.Mode} vs full: {full.Files.Count} files, {full.Symbols.Count} symbols, {usages} usages, {calls} calls, {implementations} implementations, {full.Errors} errors");
    }
}
