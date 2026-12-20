using System.Security.Cryptography;
using System.Text.Json;
using System.Text.RegularExpressions;

// Shared by anonymous and authenticated requests. Tauri verifies the actual signature before install.
internal sealed class DesktopRelease
{
    private readonly string package;
    private readonly Dictionary<string, JsonElement> assets = new(StringComparer.Ordinal);
    public string Tag { get; }
    public string Version => Tag[1..];
    public bool HasPair => assets.ContainsKey(package) && assets.ContainsKey(package + ".sig");

    public static string PackageFor(string platform) => platform switch
    {
        "macos-arm64" or "macos-x64" => "CodeAtlas-" + platform + ".app.tar.gz",
        "windows-x64" => "CodeAtlas-windows-x64.exe",
        _ => throw new ArgumentException("Unsupported update platform", nameof(platform))
    };

    public DesktopRelease(JsonElement release, string package)
    {
        this.package = package;
        Tag = release.GetProperty("tag_name").GetString() ?? throw new InvalidDataException();
        if (!Regex.IsMatch(Tag, @"\Av[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}\z") ||
            release.GetProperty("draft").GetBoolean() || release.GetProperty("prerelease").GetBoolean())
            throw new InvalidDataException();

        foreach (var asset in release.GetProperty("assets").EnumerateArray())
        {
            if (asset.GetProperty("state").GetString() != "uploaded") continue;
            var name = asset.GetProperty("name").GetString();
            if (name != package && name != package + ".sig") continue;
            if (!assets.TryAdd(name, asset.Clone())) throw new InvalidDataException();
        }
    }

    public Asset[] Plan(string expected, string? destination)
    {
        if (!HasPair || Version != expected || destination == null || !Path.IsPathFullyQualified(destination))
            throw new InvalidOperationException();
        // Validate both entries before starting either download.
        return [Read(package + ".sig", "signature", 8192), Read(package, "package", 512 * 1024 * 1024)];

        Asset Read(string name, string file, long limit)
        {
            var asset = assets[name];
            long size = asset.GetProperty("size").GetInt64();
            long id = asset.GetProperty("id").GetInt64();
            if (id <= 0 || size <= 0 || size > limit ||
                !asset.TryGetProperty("digest", out var value) || value.GetString() is not { } digest ||
                !Regex.IsMatch(digest, @"\Asha256:[0-9a-f]{64}\z"))
                throw new InvalidDataException();
            return new Asset(name, Path.Combine(destination, file), id, size, digest);
        }
    }

    internal sealed record Asset(string Name, string Target, long Id, long Size, string Digest)
    {
        public void Verify(Stream stream)
        {
            if (stream.Length != Size || Digest != "sha256:" + Convert.ToHexStringLower(SHA256.HashData(stream)))
                throw new InvalidDataException();
        }
    }
}
