using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.CodeAnalysis.CSharp;

record CacheStatus(string State, long Bytes=0, string? Warning=null);

// One directory per clone and analysis profile. Branches can share identical commits.
sealed class SnapshotStore
{
    private const int Schema = 3;
    private const int Keep = 3;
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

    public SnapshotStore(GitSource git, Options options, string sha, UnityGraph? unity, bool review=false)
    {
        this.git=git;
        this.sha=sha;
        string root=CacheRoot(options);
        key=Digest(JsonSerializer.SerializeToUtf8Bytes(new {
            Schema, git.Root, options.Unity, editorProfile=unity?.ProfileKey, options.TextOnly, options.MaxKiB,
            includes=options.Includes.Order(StringComparer.Ordinal),
            excludes=options.Excludes.Order(StringComparer.Ordinal),
            defines=options.Defines.Order(StringComparer.Ordinal),
            libraries=options.Libraries.Select(AssemblyDigest),
            compiler=typeof(CSharpCompilation).Module.ModuleVersionId,
            runtime=typeof(object).Module.ModuleVersionId
        }));
        folder=Path.Combine(root,review?"review-snapshots":"snapshots",key);
        path=Path.Combine(folder,sha+".atlas");
        Console.WriteLine($"Snapshot: {path}");
    }

    public string Profile => key;
    public CodeIndex? Load(out long bytes) => Load(path,sha,out bytes);

    public CodeIndex? Previous()
    {
        if (!Directory.Exists(folder)) return null;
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
        if (!File.Exists(path)) return null;
        using var input = new FileStream(path,FileMode.Open,FileAccess.Read,FileShare.Read|FileShare.Delete);
        bytes=input.Length;
        Span<byte> expected=stackalloc byte[SHA256.HashSizeInBytes];
        input.ReadExactly(expected);
        // Validate before decoding variable-length fields or allocating arrays.
        if (!expected.SequenceEqual(SHA256.HashData(input)))
            throw new InvalidDataException("Snapshot checksum mismatch");
        input.Position=expected.Length;
        return CodeIndex.ReadSnapshot(input,key,sha,git);
    }

    public long Save(CodeIndex data)
    {
        if (OperatingSystem.IsWindows()) Directory.CreateDirectory(folder);
        else Directory.CreateDirectory(folder,UnixFileMode.UserRead|UnixFileMode.UserWrite|UnixFileMode.UserExecute);
        string temp=Path.Combine(folder,Guid.NewGuid().ToString("N")+".tmp");
        long bytes;
        try
        {
            using (var output = new FileStream(temp,FileMode.CreateNew,FileAccess.Write,FileShare.None))
            {
                output.Position=SHA256.HashSizeInBytes;
                using var hash=SHA256.Create();
                using (var stream=new CryptoStream(output,hash,CryptoStreamMode.Write,leaveOpen:true))
                    data.WriteSnapshot(stream,key);
                bytes=output.Position;
                output.Position=0;
                output.Write(hash.Hash!);
                output.Flush(flushToDisk:true);
            }
            File.Move(temp,path,overwrite:true);
        }
        finally
        {
            File.Delete(temp);
        }
        try
        {
            var previous=new DirectoryInfo(folder).EnumerateFiles("*.atlas")
                .Where(f=>f.FullName!=path && f.Name.Length==sha.Length+6 && f.Name[..sha.Length].All(Uri.IsHexDigit))
                .OrderByDescending(f=>f.LastWriteTimeUtc).Skip(Keep-1).ToList();
            foreach (var file in previous) file.Delete();
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            Console.Error.WriteLine("Cache cleanup skipped: "+e.Message);
        }
        return bytes;
    }
}
