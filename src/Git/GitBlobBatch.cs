using System.Globalization;

// One cat-file --batch response stream. The caller owns the process and
// interleaves any local objects, which share the same byte budget.
internal sealed class GitBlobBatch(Stream input, int maxKiB, long budget)
{
    private readonly long limit = Math.Min(maxKiB * 1024L, Array.MaxLength);
    private byte[]? discard;

    private bool Admit(long size)
    {
        if (size > limit || size > budget) return false;
        budget -= size;
        return true;
    }

    public byte[]? Local(byte[] bytes) => Admit(bytes.Length) ? bytes : null;

    public byte[]? Read(string path, out long size)
    {
        size = ReadSize(path);
        byte[]? bytes = null;
        if (Admit(size))
        {
            bytes = new byte[(int)size];
            input.ReadExactly(bytes);
        }
        else
        {
            // Consume skipped payloads in bounded chunks. The next response
            // starts after this object's delimiter, even for binary objects.
            discard ??= new byte[32768];
            for (long left = size; left > 0;)
            {
                int take = (int)Math.Min(left, discard.Length);
                input.ReadExactly(discard, 0, take);
                left -= take;
            }
        }
        if (input.ReadByte() != '\n') throw new IOException("Invalid Git blob delimiter");
        return bytes;
    }

    private long ReadSize(string path)
    {
        Span<byte> header = stackalloc byte[128];
        int n = 0;
        while (true)
        {
            int b = input.ReadByte();
            if (b == '\n') break;
            if (b < 0 || n == header.Length) throw new IOException("Invalid git cat-file header");
            header[n++] = (byte)b;
        }
        // <object id> blob <size>. Parse in place, without allocating strings
        // or assuming a particular object ID length.
        ReadOnlySpan<byte> row = header[..n];
        int space = row.IndexOf((byte)' ');
        ReadOnlySpan<byte> marker = " blob "u8;
        if (space <= 0 || !row[space..].StartsWith(marker) ||
            !long.TryParse(row[(space + marker.Length)..], NumberStyles.None, CultureInfo.InvariantCulture, out var size))
            throw new IOException($"Missing Git object for {path}. Check that the clone contains its blobs.");
        return size;
    }
}
