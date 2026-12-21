using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.CodeAnalysis.CSharp;

record CacheStatus(string State, long Bytes=0, string? Warning=null, string? BaseSha=null);

// One directory per clone and analysis profile. Branches can share identical commits.
sealed class SnapshotStore
{
    private const int Schema = 4;
    private const int Keep = 3;
    internal const long DeltaBudget = 5_000_000_000;
    private readonly CodeIndex? parent;
    private readonly string? reviewDeltas;
    private readonly string extension;
    private readonly string folder;
    private readonly string key;
    private readonly GitSource git;
    private readonly string sha;
    private readonly string path;
    private static string Digest(byte[] data) => Convert.ToHexStringLower(SHA256.HashData(data));
    private static string AssemblyDigest(string dll)
    {
        using var input=File.OpenRead(dll);
        return Convert.ToHexStringLower(SHA256.HashData(input));
    }

    public static string CacheRoot(Options options)
    {
        string home=Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        string cache=OperatingSystem.IsMacOS() ? Path.Combine(home,"Library","Caches")
            : OperatingSystem.IsWindows() ? Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData)
            : Environment.GetEnvironmentVariable("XDG_CACHE_HOME") ?? Path.Combine(home,".cache");
        return options.CacheDir ?? Path.Combine(cache,"CodeAtlas");
    }

    public SnapshotStore(GitSource git, Options options, string sha, UnityGraph? unity, CodeIndex? parent=null)
    {
        this.git=git;
        this.sha=sha;
        string root=CacheRoot(options);
        key=Digest(JsonSerializer.SerializeToUtf8Bytes(new {
            Schema, Root=git.IdentityRoot, options.Unity, editorProfile=unity?.ProfileKey, options.TextOnly, options.MaxKiB,
            includes=options.Includes.Order(StringComparer.Ordinal),
            excludes=options.Excludes.Order(StringComparer.Ordinal),
            defines=options.Defines.Order(StringComparer.Ordinal),
            libraries=options.Libraries.Select(AssemblyDigest),
            compiler=typeof(CSharpCompilation).Module.ModuleVersionId,
            runtime=typeof(object).Module.ModuleVersionId
        }));
        this.parent=parent;
        reviewDeltas=parent!=null?Path.Combine(root,"review-deltas"):null;
        // Overlay encoding is versioned independently. The analysis profile
        // must stay identical to the primary and its existing disk snapshots.
        folder=reviewDeltas==null ? Path.Combine(root,"snapshots",key) :
            Path.Combine(reviewDeltas,Digest(System.Text.Encoding.UTF8.GetBytes("overlay-v1/"+key)));
        extension=parent!=null?".delta":".atlas";
        path=Path.Combine(folder,sha+extension);
        Console.WriteLine($"Snapshot: {path}");
    }

    public string Profile => key;
    public CodeIndex? Load(out long bytes) => Load(path,sha,out bytes);

    public CodeIndex? Previous()
    {
        if (parent!=null || !Directory.Exists(folder)) return null;
        foreach (var f in new DirectoryInfo(folder).EnumerateFiles("*.atlas").OrderByDescending(f=>f.LastWriteTimeUtc))
        {
            string id=Path.GetFileNameWithoutExtension(f.Name);
            if (id==sha || id.Length!=sha.Length || !id.All(Uri.IsHexDigit)) continue;
            try { return Load(f.FullName,id,out _); }
            catch (Exception e) when (e is IOException or InvalidDataException or InvalidOperationException or UnauthorizedAccessException)
            {
                Console.Error.WriteLine("Previous snapshot unavailable: "+e.Message);
            }
        }
        return null;
    }

    private CodeIndex? Load(string path,string sha,out long bytes)
    {
        bytes=0;
        if (reviewDeltas!=null && ReviewPathIsLinked()) return null;
        if (!File.Exists(path)) return null;
        using var input = new FileStream(path,FileMode.Open,FileAccess.Read,FileShare.Read|FileShare.Delete);
        bytes=input.Length;
        Span<byte> expected=stackalloc byte[SHA256.HashSizeInBytes];
        input.ReadExactly(expected);
        // Validate before decoding variable-length fields or allocating arrays.
        if (!expected.SequenceEqual(SHA256.HashData(input)))
            throw new InvalidDataException("Snapshot checksum mismatch");
        input.Position=expected.Length;
        var index=CodeIndex.ReadSnapshot(input,key,sha,git,parent);
        index.CacheIdentity=Convert.ToHexStringLower(expected);
        if (reviewDeltas!=null)
        {
            try { if (!ReviewPathIsLinked()) File.SetLastAccessTimeUtc(path,DateTime.UtcNow); }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
        }
        return index;
    }

    public long Save(CodeIndex data)
    {
        if (reviewDeltas!=null && ReviewPathIsLinked()) throw new IOException("The review cache contains a linked path.");
        if (OperatingSystem.IsWindows()) Directory.CreateDirectory(folder);
        else Directory.CreateDirectory(folder,UnixFileMode.UserRead|UnixFileMode.UserWrite|UnixFileMode.UserExecute);
        string temp=Path.Combine(folder,Guid.NewGuid().ToString("N")+".tmp");
        bool ownsTemp=false;
        long bytes;
        try
        {
            using (var output = new FileStream(temp,FileMode.CreateNew,FileAccess.Write,FileShare.None))
            {
                ownsTemp=true;
                output.Position=SHA256.HashSizeInBytes;
                using var hash=SHA256.Create();
                using (var stream=new CryptoStream(output,hash,CryptoStreamMode.Write,leaveOpen:true))
                    data.WriteSnapshot(stream,key,parent);
                bytes=output.Position;
                output.Position=0;
                output.Write(hash.Hash!);
                data.CacheIdentity=Convert.ToHexStringLower(hash.Hash!);
                output.Flush(flushToDisk:true);
            }
            // Serialize publication and eviction only. Primary snapshots have a
            // per-profile retention count, deltas share a global byte budget.
            using var gate=LockCache(reviewDeltas??folder);
            if (reviewDeltas!=null && ReviewPathIsLinked()) throw new IOException("The review cache contains a linked path.");
            File.Move(temp,path,overwrite:true);
            ownsTemp=false;
            try
            {
                if (reviewDeltas!=null) TrimReviewDeltas(reviewDeltas,DeltaBudget);
                else TrimSnapshots();
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException)
            {
                Console.Error.WriteLine("Cache cleanup skipped: "+e.Message);
            }
            return bytes;
        }
        finally
        {
            if (ownsTemp)
            {
                try { File.Delete(temp); }
                catch (Exception e) when (e is IOException or UnauthorizedAccessException)
                {
                    Console.Error.WriteLine("Snapshot temporary file cleanup skipped.");
                }
            }
        }
    }

    private void TrimSnapshots()
    {
        var previous=new DirectoryInfo(folder).EnumerateFiles("*"+extension)
            .Where(f=>f.Name!=sha+extension && f.Name.Length==sha.Length+extension.Length && f.Name[..sha.Length].All(Uri.IsHexDigit))
            .OrderByDescending(f=>f.LastWriteTimeUtc).Skip(Keep-1).ToList();
        foreach (var file in previous) file.Delete();
    }

    private bool ReviewPathIsLinked() => IsLinked(reviewDeltas!) || IsLinked(folder) || IsLinked(path);

    private static bool IsLinked(string candidate)
    {
        try { return (File.GetAttributes(candidate)&FileAttributes.ReparsePoint)!=0; }
        catch (Exception e) when (e is FileNotFoundException or DirectoryNotFoundException) { return false; }
    }

    private static FileStream LockCache(string root)
    {
        string lockPath=Path.Combine(root,"eviction.lock");
        // A slow scan can outlast the old 500 ms retry loop. Bound the wait
        // so a stuck writer still lets the reader serve its in-memory index.
        long deadline=Environment.TickCount64+3000;
        for (int delay=15; ; delay=Math.Min(delay*2,150))
        {
            if (IsLinked(root) || IsLinked(lockPath)) throw new IOException("The cache contains a linked path.");
            try { return new FileStream(lockPath,FileMode.OpenOrCreate,FileAccess.Write,FileShare.None); }
            catch (IOException e) when (e is not DirectoryNotFoundException and not PathTooLongException)
            {
                long remaining=deadline-Environment.TickCount64;
                if (remaining<=0) throw;
                Thread.Sleep((int)Math.Min(remaining,delay));
            }
        }
    }

    private static DateTime LastUsed(FileInfo file) => file.LastAccessTimeUtc>file.LastWriteTimeUtc
        ? file.LastAccessTimeUtc : file.LastWriteTimeUtc;

    private static bool DeltaName(string name) => name.EndsWith(".delta",StringComparison.Ordinal) &&
        name.Length is 46 or 70 && name.AsSpan(0,name.Length-6).IndexOfAnyExcept("0123456789abcdef")<0;

    public static (long? Bytes,int? Entries) ReviewUsage(Options options)
    {
        if (options.NoCache) return (null,null);
        string root=Path.Combine(CacheRoot(options),"review-deltas");
        try
        {
            if (IsLinked(root)) return (null,null);
            if (!Directory.Exists(root)) return (0,0);
            var files=ScanDeltas(root);
            return (files.Sum(f=>f.Length),files.Count);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return (null,null); }
    }

    private static List<(FileInfo File,long Length,DateTime LastUsed)> ScanDeltas(string root)
    {
        var scan=new EnumerationOptions { AttributesToSkip=FileAttributes.ReparsePoint, IgnoreInaccessible=true };
        var candidates=new List<(FileInfo File,long Length,DateTime LastUsed)>();
        foreach (var profile in new DirectoryInfo(root).EnumerateDirectories("*",scan))
        {
            if (profile.Name.Length!=64 || !profile.Name.All(char.IsAsciiHexDigit) || IsLinked(profile.FullName)) continue;
            try
            {
                foreach (var file in profile.EnumerateFiles("*.delta",scan))
                {
                    if (!DeltaName(file.Name)) continue;
                    long length=file.Length;
                    candidates.Add((file,length,LastUsed(file)));
                }
            }
            catch (DirectoryNotFoundException) { }
        }
        return candidates;
    }

    private static void TrimReviewDeltas(string root,long budget)
    {
        if (IsLinked(root)) return;
        var candidates=ScanDeltas(root);
        long total=candidates.Sum(f=>f.Length);
        if (total<=budget) return;
        // An entry larger than the entire budget cannot be retained at any recency.
        foreach (var (file,length,lastUsed) in candidates.OrderByDescending(entry=>entry.Length>budget)
            .ThenBy(entry=>entry.LastUsed).ThenBy(entry=>entry.File.FullName,StringComparer.Ordinal))
        {
            if (total<=budget || IsLinked(root)) break;
            try
            {
                file.Refresh();
                if (!file.Exists) { total-=length; continue; }
                if (IsLinked(file.DirectoryName!) || (file.Attributes&FileAttributes.ReparsePoint)!=0 ||
                    file.Length!=length || LastUsed(file)!=lastUsed) continue;
                file.Delete();
                total-=length;
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
        }
    }
}
