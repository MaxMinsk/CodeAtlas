using System.Text.Json;

// A CLI process can fail before it reaches the server. Keep a small per-checkout
// journal in the user cache, independent of the index and its --cache-dir.
static class CliErrors
{
    internal sealed record Entry(DateTimeOffset At,string Command,string Stage,string Failure,long ElapsedMs,int ExitCode);
    const int MaxBytes=32768;
    static string FileName(GitSource git,bool navigation=false)=>Path.Combine(SnapshotStore.CacheRoot(new Options()),
        "diagnostics",git.RepositoryKey+(navigation?".nav.jsonl":".jsonl"));

    // Validate on both sides of the disk boundary. Never forward arbitrary
    // exception text, command arguments or strings from a modified cache.
    static bool Valid(Entry row)=>
        (AgentQuery.Names.Contains(row.Command)||row.Command is "status" or "wait-ready" or "comments" or "reply" or "diff"
            or "open" or "file" or "changes" or "assembly" or "pr" or "commit") &&
        row.Stage is "options" or "checkout" or "desktop" or "revision" or "discovery" or "request" or "standalone" or "output" &&
        row.Failure is "indexing" or "starting" or "failed" or "wrong_revision" or "wrong_project" or "timeout" or "ambiguous"
            or "canceled" or "accessDenied" or "invalidData" or "process" or "io" or "json" or "invalidArgument"
            or "invalidOperation" or "review" or "http" or "other" or "protocol" or "connection" or "query" or "invalid_json" or "git" &&
        row.ExitCode is 1 or 2 && row.ElapsedMs>=0;

    public static void Append(GitSource git,Entry row)
    {
        if(!Valid(row))return;
        try{
            var path=FileName(git);
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            byte[] bytes=JsonSerializer.SerializeToUtf8Bytes(row);
            using var file=new FileStream(path,FileMode.OpenOrCreate,FileAccess.Write,FileShare.Read);
            if(file.Length+bytes.Length+1>MaxBytes)file.SetLength(0);
            file.Seek(0,SeekOrigin.End);
            file.Write(bytes);
            file.WriteByte((byte)'\n');
        }
        catch(Exception e) when(e is IOException or UnauthorizedAccessException or ArgumentException){ }
    }

    public static Entry[] Recent(GitSource git,bool navigation=false)
    {
        try{
            string path=FileName(git,navigation);
            if(!File.Exists(path))return [];
            using var file=new FileStream(path,FileMode.Open,FileAccess.Read,FileShare.ReadWrite);
            if(file.Length>MaxBytes)return [];
            var bytes=new byte[(int)file.Length];
            file.ReadExactly(bytes);
            var now=DateTimeOffset.UtcNow;
            var entries=new List<Entry>();
            foreach(var line in System.Text.Encoding.UTF8.GetString(bytes).Split('\n',StringSplitOptions.RemoveEmptyEntries)){
                try{
                    if(JsonSerializer.Deserialize<Entry>(line) is {} row && Valid(row) && row.At<=now && row.At>=now.AddDays(-7))
                        entries.Add(row);
                }
                catch(JsonException){ }
            }
            return entries.TakeLast(32).ToArray();
        }
        catch(Exception e) when(e is IOException or UnauthorizedAccessException or ArgumentException){return [];}
    }
}
