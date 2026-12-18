using System.Text.Json;
using Microsoft.Extensions.Caching.Memory;

// Only serve IDs returned by the configured GitHub providers. No login, repository,
// incoming headers, credentials or third-party avatar URL are used for the image.
sealed class GithubAvatars
{
    private sealed record Image(byte[] Bytes,string Mime);
    private static readonly HttpClient Http = new(new SocketsHttpHandler {
        AllowAutoRedirect=false, UseCookies=false, ActivityHeadersPropagator=null
    }) { Timeout=TimeSpan.FromSeconds(5), MaxResponseContentBufferSize=256*1024 };
    private readonly MemoryCache known=new(new MemoryCacheOptions {SizeLimit=8192});
    private readonly MemoryCache images=new(new MemoryCacheOptions {SizeLimit=8*1024*1024});
    // Coalesce repeated requests for the same avatar and cap simultaneous downloads.
    private readonly SemaphoreSlim[] slots=Enumerable.Range(0,6).Select(_=>new SemaphoreSlim(1)).ToArray();

    public long? Observe(JsonElement user)
    {
        if (user.ValueKind!=JsonValueKind.Object || !user.TryGetProperty("id",out var value) ||
            value.ValueKind!=JsonValueKind.Number || !value.TryGetInt64(out long id) ||
            id is <=0 or >9007199254740991) return null;
        known.Set(id,true,new MemoryCacheEntryOptions().SetSize(1).SetSlidingExpiration(TimeSpan.FromHours(12)));
        return id;
    }

    public async Task<IResult> Get(long id,HttpContext context,CancellationToken token)
    {
        if (!known.TryGetValue(id,out _)) return Results.NotFound();
        if (!images.TryGetValue(id,out Image? image))
        {
            var slot=slots[id%slots.Length];
            await slot.WaitAsync(token);
            try
            {
                if (!images.TryGetValue(id,out image))
                {
                    image=await Download(id,token);
                    images.Set(id,image,new MemoryCacheEntryOptions().SetSize(256+(image?.Bytes.Length??0))
                        .SetAbsoluteExpiration(TimeSpan.FromMinutes(image==null?1:30)));
                }
            }
            finally { slot.Release(); }
        }
        if (image==null) return Results.NoContent();
        context.Response.Headers.CacheControl="private, max-age=600";
        context.Response.Headers["X-Content-Type-Options"]="nosniff";
        context.Response.Headers["Cross-Origin-Resource-Policy"]="same-origin";
        context.Response.Headers.ContentSecurityPolicy="default-src 'none'; sandbox";
        return Results.Bytes(image.Bytes,image.Mime);
    }

    private static async Task<Image?> Download(long id,CancellationToken token)
    {
        try
        {
            string url=FormattableString.Invariant($"https://avatars.githubusercontent.com/u/{id}?s=64");
            using var result=await Http.GetAsync(url,token);
            if (!result.IsSuccessStatusCode || result.Content.Headers.ContentType?.MediaType is not {} mime) return null;
            var bytes=await result.Content.ReadAsByteArrayAsync(token);
            var (width,height)=MarkdownAssets.Dimensions(bytes,mime);
            return width is >0 and <=512 && height is >0 and <=512 ? new Image(bytes,mime) : null;
        }
        catch (Exception e) when (!token.IsCancellationRequested &&
            e is HttpRequestException or IOException or OperationCanceledException) { return null; }
    }
}
