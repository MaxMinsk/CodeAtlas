using System.Text.Json;

// The committed tree supplies unchanged files. Only the delta lives in private app storage.
sealed partial class LocalReview
{
    sealed record Checkpoint(string Head,DateTimeOffset At,Dictionary<string,byte[]?> Files,HashSet<string> Added);
    static string CheckpointPath(string path)=>Path.ChangeExtension(path,".checkpoint");
    // Continuous review asks for many patches concurrently. Decode the current
    // checkpoint once, keeping the bytes out of the workspace and the Git index.
    readonly object checkpointLock=new();
    (string? Path,DateTime Written,long Length,Checkpoint? Data) cached;
    Checkpoint? ReadCheckpoint(string path)
    {
        lock(checkpointLock){
            var file=new FileInfo(CheckpointPath(path));
            if(!file.Exists){cached=default;return null;}
            if(cached.Path==path&&file.LastWriteTimeUtc==cached.Written&&file.Length==cached.Length)return cached.Data;
            using var input=new FileStream(file.FullName,FileMode.Open,FileAccess.Read,FileShare.Read|FileShare.Delete);
            var checkpoint=JsonSerializer.Deserialize<Checkpoint>(input)??throw new InvalidDataException("Missing checkpoint.");
            if(checkpoint.Head.Length is not (40 or 64)||!checkpoint.Head.All(char.IsAsciiHexDigit))
                throw new InvalidDataException("Invalid review checkpoint.");
            cached=(path,file.LastWriteTimeUtc,file.Length,checkpoint);
            return checkpoint;
        }
    }
    static string Stamp(LocalCheckout.Entry[] files)=>Hash(JsonSerializer.Serialize(files));

    public WorktreeSnapshot? SavedSources(string branch,string? expected)
    {
        var path=StorePath(git,branch);
        var data=ReadCheckpoint(path);
        if(data==null||File.GetLastWriteTimeUtc(CheckpointPath(path)).Ticks.ToString()!=expected)return null;
        return WorktreeSnapshot.Restore(data.Head,data.Files,options);
    }

    async Task<byte[]?> ReadLocal(string path,long limit,CancellationToken token)
    {
        if(!GitSource.ValidFilePath(path)||path.Split('/').Any(p=>p.Equals(".git",StringComparison.OrdinalIgnoreCase)))
            throw new InvalidDataException("Invalid local path.");
        try{
            var item=git.Root;
            foreach(var part in path.Split('/')){
                item=Path.Join(item,part);
                if((File.GetAttributes(item)&FileAttributes.ReparsePoint)!=0)
                    throw new InvalidDataException("A linked file cannot be included in a review checkpoint.");
            }
            using var file=new FileStream(item,FileMode.Open,FileAccess.Read,FileShare.Read|FileShare.Delete);
            if(file.Length>limit)throw new InvalidDataException("Review snapshot too large. Allow up to 32 MiB total and the configured size per file.");
            var bytes=new byte[checked((int)file.Length)];
            await file.ReadExactlyAsync(bytes,token);
            return bytes;
        }
        catch(Exception e) when(e is FileNotFoundException or DirectoryNotFoundException){return null;}
    }
    async Task<IResult> Mark(Request request,LocalCheckout.State state,string path,CancellationToken token)
    {
        if(request.View is not ("all" or "reviewed"))return Error("Open All edits to save a review snapshot.");
        var original=CheckpointPath(path);
        var before=File.GetLastWriteTimeUtc(original);
        var expected=await checkout.Files("all",state.Head,token);
        if(request.WorktreeStamp!=null&&request.WorktreeStamp!=Stamp(expected))
            return Error("The working tree changed. Review the file count and try again.");
        var visible=request.View=="all"?expected:await Since(ReadCheckpoint(path)??throw new InvalidDataException("Checkpoint missing."),token);
        if(Stamp(visible)!=request.Preview)return Error("Files changed. Refresh and review the latest changes first.");
        long remaining=32L*1024*1024;
        var files=new Dictionary<string,byte[]?>(StringComparer.Ordinal);
        foreach(var entry in expected){
            if(entry.Status=="conflict")return Error("Resolve conflicts before marking this checkout reviewed.");
            if(entry.PreviousPath!=null)files[entry.PreviousPath]=null;
            var bytes=entry.Status=="removed"?null:await ReadLocal(entry.Path,Math.Min(remaining,options.MaxKiB*1024L),token);
            if(bytes==null&&entry.Status!="removed")return Error("A file disappeared. Refresh and try again.");
            files[entry.Path]=bytes;
            remaining-=bytes?.Length??0;
        }
        var latest=await checkout.Files("all",state.Head,token);
        if(!expected.SequenceEqual(latest)||state!=await checkout.Current(token))
            return Error("Changes arrived while saving. Refresh and try again.");
        var added=expected.Where(e=>e.Status is "added" or "untracked" or "renamed").Select(e=>e.Path).ToHashSet(StringComparer.Ordinal);
        var checkpoint=new Checkpoint(state.Head,DateTimeOffset.UtcNow,files,added);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        var temporary=original+"."+Guid.NewGuid().ToString("N");
        try{
            await using(var output=new FileStream(temporary,FileMode.CreateNew,FileAccess.Write,FileShare.None)){
                if(!OperatingSystem.IsWindows())File.SetUnixFileMode(temporary,UnixFileMode.UserRead|UnixFileMode.UserWrite);
                await JsonSerializer.SerializeAsync(output,checkpoint,cancellationToken:token);
            }
            lock(checkpointLock){
                if(before!=File.GetLastWriteTimeUtc(original))return Error("Another review was saved. Refresh first.");
                File.Move(temporary,original,true);
                cached=default;
            }
        }finally{File.Delete(temporary);}
        return Results.Ok(new {ok=true});
    }

    async Task<LocalCheckout.Entry[]> Since(Checkpoint checkpoint,CancellationToken token,string? only=null)
    {
        var files=(await checkout.Files("reviewed",checkpoint.Head,token,only)).ToDictionary(e=>e.Path,StringComparer.Ordinal);
        foreach(var (name,prior) in checkpoint.Files){
            if(only!=null&&name!=only)continue;
            // If an addition still exists but Git stopped listing it, it has
            // become ignored. Never open its new contents for the comparison.
            if(!files.ContainsKey(name)&&checkpoint.Added.Contains(name)&&File.Exists(Path.Join(git.Root,name)))continue;
            var current=await ReadLocal(name,options.MaxKiB*1024L,token);
            if(prior==null?current==null:current!=null&&prior.AsSpan().SequenceEqual(current)){
                files.Remove(name);
                continue;
            }
            var status=prior==null?"added":current==null?"removed":"modified";
            var version=checkpoint.At.Ticks+"-"+(current==null?"removed":Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(current)));
            files[name]=new(name,status,Version:version);
        }
        return files.Values.OrderBy(x=>x.Path,StringComparer.Ordinal).ToArray();
    }
    async Task<string> ReviewedPatch(string name,byte[]? prior,bool full,int limit,CancellationToken token)
    {
        var current=await ReadLocal(name,limit,token);
        var dir=Directory.CreateTempSubdirectory("atlas-diff-");
        var left=Path.Combine(dir.FullName,"previous");
        var right=Path.Combine(dir.FullName,"current");
        try{
            if(prior!=null)await File.WriteAllBytesAsync(left,prior,token);
            if(current!=null)await File.WriteAllBytesAsync(right,current,token);
            var diff=await checkout.Read(token,["diff","--no-index","--no-color","--no-ext-diff","--no-textconv",
                full?"--unified=1000000":"--unified=3","--",prior==null?"/dev/null":left,current==null?"/dev/null":right],limit,true);
            int hunk=diff.IndexOf("\n@@ ",StringComparison.Ordinal);
            if(hunk>=0)return "diff --git a/previous b/current\n--- a/previous\n+++ b/current"+diff[hunk..];
            return diff.Contains("\nBinary files ",StringComparison.Ordinal)?"diff --git a/previous b/current\nBinary files differ\n":"";
        }finally{File.Delete(left);File.Delete(right);dir.Delete();}
    }
}
