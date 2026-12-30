using System.Diagnostics;
using System.Text;

sealed class LocalCheckout(GitSource git)
{
    public record Entry(string Path,string Status,string? PreviousPath=null,string? Version=null);
    public record Checkout(string Path,string Branch,string Head,int Count,long Changed);
    public record State(string Branch,string Head);

    // Bound worktree reads separately from indexing and never refresh remote refs.
    public async Task<string> Read(CancellationToken token, string[] args,int limit=8*1024*1024,bool difference=false)
    {
        using var metric=AgentMetrics.Measure(AgentMetrics.Stage.Git);
        using var timeout=CancellationTokenSource.CreateLinkedTokenSource(token);
        timeout.CancelAfter(TimeSpan.FromSeconds(25));
        var start=git.LocalReadInfo(["--literal-pathspecs","-c","core.fsmonitor=false",..args]);
        using var p=Process.Start(start)!;
        p.StandardInput.Close();
        var errors=p.StandardError.ReadToEndAsync(timeout.Token);
        try
        {
            var text=new StringBuilder();
            char[] buffer=new char[16384];
            int n;
            while((n=await p.StandardOutput.ReadAsync(buffer,timeout.Token))!=0)
            {
                if(text.Length+n>limit)throw new InvalidDataException("Too much data for local review. Narrow the comparison.");
                text.Append(buffer,0,n);
            }
            await p.WaitForExitAsync(timeout.Token);
            await errors;
            if(p.ExitCode!=0 && !(difference&&p.ExitCode==1))throw new IOException("Git could not read this checkout. Check the branch or comparison target.");
            return text.ToString();
        }
        finally
        {
            if(!p.HasExited) p.Kill(true);
        }
    }

    public async Task<string> Head(CancellationToken token) =>
        (await Read(token,["rev-parse","--verify","HEAD"],128)).Trim();

    public async Task<State> Current(CancellationToken token)
    {
        var lines=await Head(token);
        var branch=(await Read(token,["rev-parse","--symbolic-full-name","HEAD"],8192)).Trim();
        return new(branch.StartsWith("refs/heads/",StringComparison.Ordinal)?branch[11..]:"detached@"+lines[..8],lines);
    }

    public async Task<string> Basis(string head,string view,string? target,CancellationToken token)
    {
        if(view!="branch")return head;
        target=target?.Trim();
        if(string.IsNullOrWhiteSpace(target)||target.StartsWith('-')||target.Length>1024||target.Any(char.IsControl))
            throw new InvalidDataException("Choose a local branch or remote-tracking ref.");
        var sha=(await Read(token,["rev-parse","--verify","--end-of-options",target+"^{commit}"],128)).Trim();
        return (await Read(token,["merge-base",sha,head],128)).Trim();
    }

    public async Task<string> SuggestedBase(State state,CancellationToken token)
    {
        string[] names=["origin/develop","develop","origin/main","main","origin/master","master"];
        var refs=(await Read(token,["for-each-ref","--format=%(refname:short)","--",
            ..names.Select(name=>(name.StartsWith("origin/")?"refs/remotes/":"refs/heads/")+name)]))
            .Split(['\r','\n'],StringSplitOptions.RemoveEmptyEntries);
        return names.FirstOrDefault(name=>name!=state.Branch&&refs.Contains(name))??"";
    }

    public static async Task<List<Checkout>> Activity(string folder)
    {
        using var deadline=new CancellationTokenSource(TimeSpan.FromSeconds(30));
        var token=deadline.Token;
        var root=GitSource.OpenDirectory(folder);
        var check=new LocalCheckout(root);
        var paths=(await check.Read(token,["worktree","list","--porcelain","-z"],512*1024))
            .Split('\0').Where(s=>s.StartsWith("worktree ",StringComparison.Ordinal)).Select(s=>s[9..]);
        var results=new List<Checkout>();
        foreach(var path in paths.Prepend(root.Root).Select(Path.GetFullPath)
            .Distinct(OperatingSystem.IsWindows()?StringComparer.OrdinalIgnoreCase:StringComparer.Ordinal).Take(24))
        {
            if (token.IsCancellationRequested)break;
            try
            {
                if(!Directory.Exists(path))continue;
                var local=new LocalCheckout(new GitSource(path));
                var fields=(await local.Read(token,["status","--porcelain=v2","--branch","--untracked-files=all","-z"])).Split('\0');
                string? branch=null,head=null;
                int count=0;
                long changed=0;
                for(int i=0;i<fields.Length;i++)
                {
                    var row=fields[i];
                    if(row.StartsWith("# branch.oid "))head=row[13..];
                    if(row.StartsWith("# branch.head "))branch=row[14..];
                    if(row.Length==0)continue;
                    int parts=row[0] switch { '1'=>9,'2'=>10,'?'=>2,'u'=>11,_=>0 };
                    if(parts==0)continue;
                    var file=row.Split(' ',parts)[^1];
                    if(row[0]=='2')i++;
                    count++;
                    if(!GitSource.ValidFilePath(file))continue;
                    var info=new FileInfo(Path.Join(path,file));
                    if(info.Exists)changed=Math.Max(changed,new DateTimeOffset(info.LastWriteTimeUtc).ToUnixTimeSeconds());
                }
                if(branch==null || head==null || head.Length<8 || head=="(initial)")continue;
                long.TryParse((await local.Read(token,["log","-1","--format=%ct"],64)).Trim(),out long committed);
                results.Add(new(path,branch=="(detached)"?"detached@"+head[..8]:branch,head,count,Math.Max(changed,committed)));
            }
            catch(Exception e) when(e is IOException or UnauthorizedAccessException or InvalidOperationException or OperationCanceledException) { }
        }
        return results;
    }

    static string[] Diff(string view,string basis) =>
        ["diff","--no-ext-diff","--no-textconv","--no-color",view=="reviewed"?"--no-renames":"--find-renames","--ignore-submodules=all",
         ..(view=="staged"?new[]{"--cached"}:Array.Empty<string>()),
         ..(view=="unstaged"?Array.Empty<string>():new[]{basis})];

    public async Task<Entry[]> Files(string view,string basis,CancellationToken token,string? pathFilter=null,string? previousFilter=null,bool includeVersions=true)
    {
        string[] paths=pathFilter==null?[]:previousFilter==null?[pathFilter]:[pathFilter,previousFilter];
        // Raw records include index object IDs. Unstaged destinations have a
        // zero ID, so also sample their file metadata for viewed-state refresh.
        var fields=(await Read(token,[..Diff(view,basis),"--raw","--no-abbrev","-z","--",..paths])).Split('\0');
        string Version(string path,string record)
        {
            if(!includeVersions||view=="staged"||pathFilter!=null)return record;
            var file=new FileInfo(Path.Join(git.Root,path));
            try{return file.Exists?$"{record}:{file.LastWriteTimeUtc.Ticks}:{file.Length}":record;}
            catch(Exception e) when(e is IOException or UnauthorizedAccessException){return record;}
        }
        var files=new List<Entry>();
        for(int i=0;i+1<fields.Length && fields[i].Length>0;)
        {
            string record=fields[i++];
            char kind=record[record.LastIndexOf(' ')+1];
            string? previous=kind=='R'?fields[i++]:null;
            var path=fields[i++];
            if(!GitSource.ValidFilePath(path)||previous!=null&&!GitSource.ValidFilePath(previous))continue;
            files.Add(new(path,kind switch {'R'=>"renamed",'A'=>"added",'D'=>"removed",'U'=>"conflict",_=>"modified"},previous,Version(path,record)));
        }
        if(view!="staged")
        {
            var untracked=await Read(token,["ls-files","--others","--exclude-standard","-z","--",..paths]);
            foreach(string path in untracked.Split('\0').Where(GitSource.ValidFilePath))
                files.Add(new(path,"untracked",Version:Version(path,"?")));
        }
        return files.DistinctBy(f=>f.Path).OrderBy(f=>f.Path,StringComparer.Ordinal).ToArray();
    }

    public async Task<string> Patch(Entry entry,string view,string basis,bool full,int limit,CancellationToken token)
    {
        var context=full?"--unified=1000000":"--unified=3";
        if(entry.Status=="untracked")
        {
            var item=git.Root;
            foreach(var part in entry.Path.Split('/'))
            {
                item=Path.Join(item,part);
                if((File.GetAttributes(item)&FileAttributes.ReparsePoint)!=0)
                    throw new InvalidDataException("Linked files are excluded from local previews.");
            }
            if(new FileInfo(item).Length>limit)throw new InvalidDataException("File too large for local preview.");
            return await Read(token,["diff","--no-index","--no-color","--no-ext-diff","--no-textconv",context,"--","/dev/null",entry.Path],limit,true);
        }
        return await Read(token,[..Diff(view,basis),context,"--",..(entry.PreviousPath==null?new[]{entry.Path}:new[]{entry.PreviousPath,entry.Path})],limit);
    }
}
