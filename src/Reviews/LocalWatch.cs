// A watcher is a hint, never an authority. The client still reconciles with Git
// on entry, on demand, after overflow and periodically while Changes is visible.
sealed partial class LocalReview
{
    readonly object watchLock=new();
    FileSystemWatcher? watcher;
    FileSystemWatcher? gitWatcher;
    (string? Path,long Written,int Count) replies;
    long generation;
    int failed;
    DateTime retryAt;
    long WatchVersion=>Interlocked.Read(ref generation);

    void StopWatching()
    {
        lock(watchLock){
            watcher?.Dispose();
            watcher=null;
            gitWatcher?.Dispose();
            gitWatcher=null;
        }
    }
    async Task StartWatching(CancellationToken token)
    {
        if(watcher!=null&&Volatile.Read(ref failed)==0||DateTime.UtcNow<retryAt)return;
        var linked=File.Exists(Path.Join(git.Root,".git"))?
            (await checkout.Read(token,["rev-parse","--absolute-git-dir"],32768)).TrimEnd('\r','\n'):null;
        lock(watchLock){
            if(watcher!=null&&Volatile.Read(ref failed)==0||DateTime.UtcNow<retryAt)return;
            StopWatching();
            Interlocked.Exchange(ref failed,0);
            try{
                watcher=new FileSystemWatcher(git.Root){
                    IncludeSubdirectories=true,InternalBufferSize=32768,
                    NotifyFilter=NotifyFilters.FileName|NotifyFilters.DirectoryName|NotifyFilters.LastWrite|NotifyFilters.Size
                };
                void Changed(object sender,FileSystemEventArgs args){
                    string name=args.Name?.Replace('\\','/')??"";
                    if(sender==gitWatcher&&name is not ("HEAD" or "index"))return;
                    if(name.StartsWith(".git/",StringComparison.Ordinal)&&name is not (".git/HEAD" or ".git/index" or ".git/packed-refs")
                        &&!name.StartsWith(".git/refs/heads/",StringComparison.Ordinal))return;
                    if(name.StartsWith("Library/",StringComparison.Ordinal)&&options.Unity)return;
                    Interlocked.Increment(ref generation);
                }
                void Subscribe(FileSystemWatcher source){
                    source.Changed+=Changed;
                    source.Created+=Changed;
                    source.Deleted+=Changed;
                    source.Renamed+=Changed;
                    source.Error+=(_,_)=>{Interlocked.Exchange(ref failed,1);Interlocked.Increment(ref generation);};
                    source.EnableRaisingEvents=true;
                }
                Subscribe(watcher);
                if(linked!=null)Subscribe(gitWatcher=new FileSystemWatcher(linked));
                Interlocked.Increment(ref generation);
            }
            catch(Exception e) when(e is IOException or UnauthorizedAccessException or PlatformNotSupportedException or ArgumentException){
                StopWatching();
                retryAt=DateTime.UtcNow.AddMinutes(2);
            }
        }
    }
    IResult Pulse(string? branch)
    {
        if(string.IsNullOrEmpty(branch))return Results.BadRequest();
        var file=StorePath(git,branch);
        var written=File.GetLastWriteTimeUtc(file).Ticks;
        int unread;
        lock(watchLock){
            if(replies.Path!=file||replies.Written!=written)
                replies=(file,written,LoadNotes(git,branch).Where(n=>!n.Resolved).Sum(n=>n.Replies?.Count(r=>!r.Read)??0));
            unread=replies.Count;
        }
        return Results.Ok(new {version=WatchVersion,watching=watcher!=null&&Volatile.Read(ref failed)==0,unread,
            notesVersion=written.ToString(),reviewedAt=File.Exists(CheckpointPath(file))?
                File.GetLastWriteTimeUtc(CheckpointPath(file)):(DateTime?)null});
    }
}
