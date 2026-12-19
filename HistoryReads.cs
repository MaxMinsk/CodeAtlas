using System.Threading.Channels;

// A Git log process owns the merge traversal and the current filename.
// A soft timeout ends the HTTP request only. Keep up to two one-page
// continuations so a retry can use that same walk, even inside a merge.
sealed class HistoryReads(GitSource git)
{
    private readonly SemaphoreSlim readers=new(2);
    private sealed record Continuation(Walk Walk,Timer Expiration);
    private readonly Dictionary<(string Sha,string Path,int Offset),Continuation> paused=[];

    public sealed class Walk(string sha,string path,int offset)
    {
        private readonly CancellationTokenSource stop=new(TimeSpan.FromMinutes(3));
        // FileHistory.List emits at most PageSize + 1 entries. The last
        // entry only indicates whether there is another page.
        private readonly Channel<FileVersion> channel=Channel.CreateBounded<FileVersion>(CommitReview.PageSize+1);
        public readonly List<FileVersion> Page=[];
        public string? Boundary { get; private set; }
        public int Offset => offset;
        public ChannelReader<FileVersion> Reader => channel.Reader;
        public void Stop()
        {
            stop.Cancel();
            stop.Dispose();
        }

        public void Run(GitSource source,SemaphoreSlim slots)
        {
            Exception? failure=null;
            try
            {
                foreach(var v in FileHistory.List(source,sha,null,path,offset,stop.Token,onBoundary:id=>Boundary??=id))
                    if(!channel.Writer.TryWrite(v))throw new IOException("Git history page exceeded its limit.");
            }
            catch(Exception ex) when(ex is not OutOfMemoryException){failure=ex;}
            finally
            {
                channel.Writer.TryComplete(failure);
                slots.Release();
            }
        }
    }

    public async Task<(Walk? Walk,bool Resumed)> Open(string sha,string path,int offset,CancellationToken client)
    {
        lock(paused)
            if(paused.Remove((sha,path,offset),out var saved))
            {
                saved.Expiration.Dispose();
                return (saved.Walk,true);
            }
        if(!await readers.WaitAsync(TimeSpan.FromSeconds(5),client))return (null,false);
        var walk=new Walk(sha,path,offset);
        _=Task.Run(()=>walk.Run(git,readers));
        return (walk,false);
    }

    public void Pause(string sha,string path,Walk walk)
    {
        var key=(sha,path,walk.Offset+walk.Page.Count);
        void Drop(Continuation entry)
        {
            entry.Expiration.Dispose();
            entry.Walk.Stop();
        }
        lock(paused)
        {
            if(paused.Remove(key,out var old))Drop(old);
            if(paused.Count>=2)
            {
                var first=paused.First();
                paused.Remove(first.Key);
                Drop(first.Value);
            }
            // Repeated timeouts can pause the same walk at the same offset.
            // Only the current timer may evict it.
            Continuation? saved=null;
            saved=new(walk,new Timer(_=>{
                lock(paused)
                    if(paused.GetValueOrDefault(key)==saved && paused.Remove(key))Drop(saved!);
            },null,TimeSpan.FromSeconds(90),Timeout.InfiniteTimeSpan));
            paused.Add(key,saved);
        }
    }
}

// Export counts and durations only. No paths, refs, commit messages or IDs.
sealed class HistoryMetrics
{
    private readonly object gate=new();
    private int requests,hits,resumes,timeouts,stops,errors;
    private long? firstMs;
    private long elapsedMs;
    private int records;
    private string outcome="none";

    public void Record(string result,long elapsed,long? first,int count,bool resumed=false)
    {
        lock(gate)
        {
            requests++;
            if (resumed) resumes++;
            if (result=="cached") hits++;
            if (result=="timeout") timeouts++;
            if (result=="cancelled") stops++;
            if (result=="failed") errors++;
            outcome=result;
            records=count;
            firstMs=first;
            elapsedMs=elapsed;
        }
    }

    public object Snapshot()
    {
        lock(gate)return new {requests,hits,resumes,timeouts,stops,errors,
            last=new {outcome,records,firstMs,elapsedMs}};
    }
}
