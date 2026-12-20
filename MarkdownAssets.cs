using System.Diagnostics;
using System.Text;
using static System.Buffers.Binary.BinaryPrimitives;

static class MarkdownAssets
{
    private const int MaxBytes=8*1024*1024;
    private const int MaxDimension=16_384;
    private const long MaxPixels=32L*1024*1024;
    private static ReadOnlySpan<byte> PngSignature=>[137,80,78,71,13,10,26,10];

    public static void Map(WebApplication app,GitSource git,Options options,Func<string,bool> available,SemaphoreSlim reads)
    {
        app.MapGet("/api/markdown-image",async Task (HttpContext context,string sha,string path,CancellationToken token)=>
        {
            if (sha.Length is not (40 or 64) || !sha.All(char.IsAsciiHexDigit) || !available(sha))
            { context.Response.StatusCode=409; return; }
            if (!GitSource.ValidFilePath(path) || !options.InScope(path)) { context.Response.StatusCode=404; return; }
            string? mime=Path.GetExtension(path).ToLowerInvariant() switch {
                ".png"=>"image/png", ".jpg" or ".jpeg"=>"image/jpeg", ".gif"=>"image/gif", ".webp"=>"image/webp", _=>null
            };
            if (mime==null) { context.Response.StatusCode=415; return; }

            await reads.WaitAsync(token);
            try
            {
                using var timeout=CancellationTokenSource.CreateLinkedTokenSource(token,app.Lifetime.ApplicationStopping);
                timeout.CancelAfter(TimeSpan.FromSeconds(10));
                var blob=await FindBlob(git,sha,path,timeout.Token);
                if (blob is not {} entry) { context.Response.StatusCode=404; return; }
                if (entry.Size>Math.Min(MaxBytes,options.MaxKiB*1024L)) { context.Response.StatusCode=413; return; }
                var (bytes,_)=await ReadGit(git,(int)entry.Size,true,timeout.Token,"cat-file","blob",entry.Id);
                var (width,height)=Dimensions(bytes,mime);
                if (width==0 || height==0) { context.Response.StatusCode=415; return; }
                if (width>MaxDimension || height>MaxDimension || (long)width*height>MaxPixels)
                { context.Response.StatusCode=413; return; }

                context.Response.Headers["X-Content-Type-Options"]="nosniff";
                context.Response.Headers["Cross-Origin-Resource-Policy"]="same-origin";
                context.Response.Headers.ContentSecurityPolicy="default-src 'none'; sandbox";
                await Results.Bytes(bytes,mime).ExecuteAsync(context);
            }
            catch (Exception e) when (!context.Response.HasStarted && !token.IsCancellationRequested &&
                e is IOException or InvalidOperationException or System.ComponentModel.Win32Exception or OperationCanceledException)
            { context.Response.StatusCode=502; }
            finally { reads.Release(); }
        });
    }

    private static async Task<(string Id,long Size)?> FindBlob(GitSource git,string sha,string path,CancellationToken token)
    {
        var (bytes,length)=await ReadGit(git,Encoding.UTF8.GetByteCount(path)+512,false,token,
            "--literal-pathspecs","ls-tree","-lz","--full-tree",sha,"--",path);
        string row=Encoding.UTF8.GetString(bytes,0,length);
        return GitSource.FileEntry(row,sha,path);
    }

    private static async Task<(byte[] Bytes,int Length)> ReadGit(GitSource git,int limit,bool exact,CancellationToken token,params string[] args)
    {
        var info=git.LocalReadInfo(args);

        using var process=Process.Start(info) ?? throw new IOException("Could not read Git image data.");
        process.StandardInput.Close();
        var errors=process.StandardError.BaseStream.CopyToAsync(Stream.Null,token);
        try
        {
            var bytes=new byte[limit];
            var stdout=process.StandardOutput.BaseStream;
            int length=await stdout.ReadAtLeastAsync(bytes,limit,false,token).AsTask().WaitAsync(token);
            if ((exact && length!=limit) || (length==limit && await stdout.ReadAsync(new byte[1],token).AsTask().WaitAsync(token)!=0))
                throw new IOException("Unexpected Git image data length.");
            await Task.WhenAll(process.WaitForExitAsync(token),errors).WaitAsync(token);
            if (process.ExitCode!=0) throw new IOException("Could not read Git image data.");
            return (bytes,length);
        }
        finally
        {
            try { if (!process.HasExited) process.Kill(entireProcessTree:true); }
            catch (InvalidOperationException) when (process.HasExited) { }
        }
    }

    internal static (uint Width,uint Height) Dimensions(ReadOnlySpan<byte> data,string mime) => mime switch {
        "image/png" when data.Length>=45 && data.StartsWith(PngSignature) &&
            ReadUInt32BigEndian(data[8..])==13 && data[12..16].SequenceEqual("IHDR"u8) && data[^8..^4].SequenceEqual("IEND"u8) =>
            (ReadUInt32BigEndian(data[16..]),ReadUInt32BigEndian(data[20..])),
        "image/gif" when data.Length>=14 && data[^1]==0x3b && (data.StartsWith("GIF87a"u8) || data.StartsWith("GIF89a"u8)) =>
            (ReadUInt16LittleEndian(data[6..]),ReadUInt16LittleEndian(data[8..])),
        "image/jpeg" => JpegDimensions(data),
        "image/webp" => WebPDimensions(data),
        _ => default
    };

    private static (uint Width,uint Height) JpegDimensions(ReadOnlySpan<byte> data)
    {
        if (data.Length<12 || data[0]!=0xff || data[1]!=0xd8 || data[^2]!=0xff || data[^1]!=0xd9) return default;
        int offset=2;
        while (offset<data.Length)
        {
            if (data[offset++]!=0xff) return default;
            while (offset<data.Length && data[offset]==0xff) offset++;
            if (offset>data.Length-3) return default;
            byte marker=data[offset++];
            if (marker is 0xda or 0xd9 or 0xd8 or 0) return default;
            if (marker==1) continue;
            int segment=ReadUInt16BigEndian(data[offset..]);
            if (segment<2 || segment>data.Length-offset) return default;
            // Start-of-frame markers carry the visible dimensions before any image scan.
            if (marker is >=0xc0 and <=0xcf and not (0xc4 or 0xc8 or 0xcc))
                return segment>=8?(ReadUInt16BigEndian(data[(offset+5)..]),ReadUInt16BigEndian(data[(offset+3)..])):default;
            offset+=segment;
        }
        return default;
    }

    private static (uint Width,uint Height) WebPDimensions(ReadOnlySpan<byte> data)
    {
        if (data.Length<25 || !data.StartsWith("RIFF"u8) || !data[8..12].SequenceEqual("WEBP"u8) ||
            ReadUInt32LittleEndian(data[4..])!=data.Length-8) return default;
        uint length=ReadUInt32LittleEndian(data[16..]);
        if (length>data.Length-20) return default;
        var chunk=data.Slice(20,(int)length);
        var type=data[12..16];
        if (type.SequenceEqual("VP8 "u8) && chunk.Length>=10 && chunk[3]==0x9d && chunk[4]==1 && chunk[5]==0x2a)
            return ((uint)(ReadUInt16LittleEndian(chunk[6..])&0x3fff),(uint)(ReadUInt16LittleEndian(chunk[8..])&0x3fff));
        if (type.SequenceEqual("VP8L"u8) && chunk.Length>=5 && chunk[0]==0x2f)
        {
            uint bits=ReadUInt32LittleEndian(chunk[1..]);
            return (1+(bits&0x3fff),1+((bits>>14)&0x3fff));
        }
        if (type.SequenceEqual("VP8X"u8) && chunk.Length==10)
        {
            // The extended header stores adjacent 24-bit little-endian canvas sizes minus one.
            uint width=ReadUInt32LittleEndian(chunk[4..])&0xffffff;
            uint height=ReadUInt32LittleEndian(chunk[6..])>>8;
            return (width+1,height+1);
        }
        return default;
    }
}
