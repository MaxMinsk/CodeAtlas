using System.Collections.Concurrent;
using System.Globalization;
using System.Text;
using Microsoft.Extensions.Caching.Memory;

record CommitDetails(string Sha, string Author, string Date, string Message, string? Parent,
    ReviewFile[] Files, bool Truncated, long? AvatarId=null, bool Boundary=false);
record HistoryEntry(string Sha, string Author, string Date, string Message,
    string FullSha, string[]? Parents, bool Boundary);
record PullCommit(string Sha,string Author,string Date,string Message,long? AvatarId=null);
record PullCommitPage(PullCommit[] Items,bool More,bool Truncated=false)
{
    public const int Size=100;
}

static class CommitReview
{
    public const int PageSize = 50;
    private const int FileLimit = 500;
    private const int PatchLimit = 128 * 1024;

    public static HistoryEntry[] History(GitSource git, string sha, int offset, string? path, string? author, string? query)
    {
        ValidateSnapshot(sha);
        if (offset < 0) throw new ArgumentException("The history offset must be nonnegative.", nameof(offset));
        if (path != null) ValidatePath(path);

        if (author?.Length>100 || query?.Length>200 ||
            new[]{author,query}.Any(s=>s?.Any(char.IsControl)==true))
            throw new ArgumentException("Invalid history filter.");
        var filters=new List<string>();
        if (!string.IsNullOrWhiteSpace(author)) filters.Add("--author="+author.Trim());
        if (!string.IsNullOrWhiteSpace(query)) filters.Add("--grep="+query.Trim());
        bool graph=path==null && filters.Count==0;
        if (graph) filters.Add("--topo-order");
        // This file shows a single literal path. A shallow edge in one side
        // of a merge must not count towards pagination or hide older changes.
        if (path == null) filters.AddRange([$"-{PageSize}", $"--skip={offset.ToString(CultureInfo.InvariantCulture)}"]);
        string[] args = ["--literal-pathspecs", "log", "--no-follow", "--fixed-strings", "--regexp-ignore-case",
            ..filters, "--no-patch", "--no-notes", "--no-show-signature", "--encoding=UTF-8", "-z",
            "--format=%h%x00%H%x00%P%x00%an%x00%as%x00%s", sha, "--"];
        if (path != null) args = [..args, path];
        using var records = git.ReadNulFields(args).GetEnumerator();
        var revisions = new List<HistoryEntry>(PageSize);
        while (revisions.Count < PageSize && records.MoveNext())
        {
            string hash = records.Current.Value;
            string fullHash = Next(records).Value;
            string parents = Next(records).Value;
            string name = Next(records).Value;
            string date = Next(records).Value;
            string subject = Next(records).Value;
            bool boundary=parents.Length==0 && git.IsHistoryBoundary(fullHash);
            if (path != null)
            {
                if (boundary) continue;
                if (offset > 0) { offset--; continue; }
            }
            revisions.Add(new(hash, Clean(name), date, Clean(subject), fullHash,
                graph ? parents.Split(' ',StringSplitOptions.RemoveEmptyEntries) : null, boundary));
        }
        return revisions.ToArray();
    }

    public static CommitDetails Details(GitSource git, string sha, string id)
    {
        string hash = Resolve(git, sha, id);
        var commit = ReadCommit(git, hash);
        if (commit.Boundary) return commit;
        var (files, truncated) = Changes(git, hash, commit.Parent).Summary();
        return commit with { Files = files, Truncated = truncated || commit.Truncated };
    }

    // Oldest first, like GitHub. Count the range before applying --skip:
    // Git limits the result *before* reversing it.
    public static PullCommitPage PullHistory(GitSource git,string from,string to,int page)
    {
        ValidateSnapshot(from);
        ValidateSnapshot(to);
        string range=from+".."+to;
        int total=Count(git.Run("rev-list","--count",range,"--").Trim());
        long offset=(long)(page-1)*PullCommitPage.Size;
        if (offset>=total) return new([],false);
        int take=Math.Min(total-(int)offset,PullCommitPage.Size);
        int skip=total-(int)offset-take;
        using var fields=git.ReadNulFields("log","--reverse","--no-patch","--no-notes","--no-show-signature",
            "--encoding=UTF-8","-z","-"+take.ToString(CultureInfo.InvariantCulture),
            "--skip="+skip.ToString(CultureInfo.InvariantCulture),"--format=%H%x00%an%x00%aI%x00%s",range,"--").GetEnumerator();
        var commits=new List<PullCommit>(take);
        while (fields.MoveNext())
            commits.Add(new(fields.Current.Value,Clean(Next(fields).Value),Next(fields).Value,Clean(Next(fields).Value)));
        return new(commits.ToArray(),skip>0);
    }

    public static ReviewFile Patch(GitSource git, string sha, string id, string path) =>
        PatchWithRange(git, sha, id, path).File;

    internal static (string? From, string To, ReviewFile File) PatchWithRange(GitSource git, string sha, string id, string path)
    {
        ValidatePath(path);
        string hash = Resolve(git, sha, id);
        var commit = ReadCommit(git, hash);
        if (commit.Boundary)
            throw new ReviewException(409,"Local history ends here. Fetch earlier commits to compare this change.");
        return (commit.Parent, hash, ReadPatch(git, hash, commit.Parent, path));
    }

    public static ReviewFile[] FilesBetween(GitSource git, string from, string to, out bool truncated)
    {
        ValidateSnapshot(from);
        ValidateSnapshot(to);
        var (files, limited) = Changes(git, to, from).Summary();
        truncated = limited;
        return files;
    }

    public static ReviewFile PatchBetween(GitSource git, string from, string to, string path)
    {
        ValidateSnapshot(from);
        ValidateSnapshot(to);
        ValidatePath(path);
        return ReadPatch(git, to, from, path);
    }

    private static ReviewFile ReadPatch(GitSource git, string hash, string? parent, string path)
    {
        var changes = Changes(git, hash, parent);
        // A pathological range can exhaust the metadata budget. Retain
        // direct access to any file beyond that point, including renames.
        if (changes.Truncated && !changes.Positions.ContainsKey(path))
            changes = ReadChanges(git, hash, parent, path);
        if (!changes.Positions.TryGetValue(path, out int index))
            throw new KeyNotFoundException("The commit does not change this file.");
        ReviewFile file = changes.Files[index];
        if (file.Binary) return file;
        string[] args = [..DiffArgs(hash, parent, file.PreviousPath != null), "--patch", "--unified=3",
            "--src-prefix=a/", "--dst-prefix=b/", "--submodule=short", "--", ExactPathspec(path)];
        if (file.PreviousPath != null) args = [..args, ExactPathspec(file.PreviousPath)];

        var (patch, truncated) = git.RunLimited(PatchLimit, args);
        if (truncated)
        {
            int lastLine = patch.LastIndexOf('\n');
            if (lastLine >= 0) patch = patch[..(lastLine + 1)];
            else if (char.IsHighSurrogate(patch[^1])) patch = patch[..^1];
        }
        return file with { Patch = patch, Truncated = truncated };
    }

    private static CommitDetails ReadCommit(GitSource git, string hash)
    {
        using var records = git.ReadNulFields("log", "-1", "-z", "--no-patch", "--no-notes",
            "--no-show-signature", "--encoding=UTF-8", "--format=%P%x00%an%x00%as%x00%B", hash,
            "--").GetEnumerator();
        string parents = Next(records).Value;
        var author = Next(records);
        string date = Next(records).Value;
        var message = Next(records);
        string? parent = parents.Length > 0 ? parents.Split(' ', 2)[0] : null;
        if (records.MoveNext()) throw new IOException("Unexpected Git commit metadata.");
        return new(hash, Clean(author.Value), date, Clean(message.Value), parent, [], author.Truncated || message.Truncated,
            Boundary: parent == null && git.IsHistoryBoundary(hash));
    }

    private const int MapBudget = 8 * 1024 * 1024;
    private readonly record struct RangeKey(string Repository, string? From, string To);
    private sealed record ChangeMap(ReviewFile[] Files, Dictionary<string,int> Positions, bool Truncated, int Size)
    {
        public (ReviewFile[], bool) Summary() =>
            (Files.Take(FileLimit).ToArray(), Truncated || Files.Length > FileLimit);
    }
    private static readonly MemoryCache maps = new(new MemoryCacheOptions { SizeLimit = 2 * MapBudget });
    private static readonly ConcurrentDictionary<RangeKey, Lazy<ChangeMap>> loading = new();

    // Validate commit/PR membership before this lookup. Cache only the
    // metadata for the exact pair, never patch text or access decisions.
    private static ChangeMap Changes(GitSource git, string hash, string? parent)
    {
        var key = new RangeKey(git.RepositoryKey, parent, hash);
        if (maps.TryGetValue(key, out ChangeMap? cached)) return cached!;
        var pending = loading.GetOrAdd(key, _ => new Lazy<ChangeMap>(() =>
        {
            if (maps.TryGetValue(key, out ChangeMap? available)) return available!;
            var map = ReadChanges(git, hash, parent, null);
            return maps.Set(key, map, new MemoryCacheEntryOptions().SetSize(map.Size)
                .SetAbsoluteExpiration(TimeSpan.FromMinutes(5)));
        }));
        try { return pending.Value; }
        finally { loading.TryRemove(new KeyValuePair<RangeKey, Lazy<ChangeMap>>(key, pending)); }
    }

    private static ChangeMap ReadChanges(GitSource git, string hash, string? parent, string? requestedPath)
    {
        var files = new List<ReviewFile>();
        var positions = new Dictionary<string, int>(StringComparer.Ordinal);
        int size = 1024;
        bool truncated = false;
        using var records = git.ReadNulFields([..DiffArgs(hash, parent, true), "--raw", "--no-abbrev", "--numstat", "-z", "--"])
            .GetEnumerator();
        while (records.MoveNext())
        {
            string entry = records.Current.Value;
            if (entry.StartsWith(':'))
            {
                char kind = entry[entry.LastIndexOf(' ') + 1];
                var oldPath = Next(records);
                var path = kind == 'R' ? Next(records) : oldPath;
                if (requestedPath != null && path.Value != requestedPath) continue;
                int weight = 288 + 2 * (entry.Length + path.Value.Length + (kind == 'R' ? oldPath.Value.Length : 0));
                if (truncated || size + weight > MapBudget || path.Truncated || oldPath.Truncated)
                {
                    truncated = true;
                    continue;
                }
                string status = kind switch { 'A' => "added", 'D' => "removed", 'R' => "renamed", _ => "modified" };
                size += weight;
                positions.Add(path.Value, files.Count);
                // Both full object IDs and modes identify the exact comparison
                // before the UI requests any of the lazy file patches.
                files.Add(new(path.Value, kind == 'R' ? oldPath.Value : null, status, 0, 0, ContentId:entry));
            }
            else
            {
                int firstTab = entry.IndexOf('\t');
                int secondTab = firstTab < 0 ? -1 : entry.IndexOf('\t', firstTab + 1);
                if (secondTab < 0) throw new IOException("Invalid Git diff statistics.");
                string path = entry[(secondTab + 1)..];
                bool pathTruncated = records.Current.Truncated;
                if (path.Length == 0)
                {
                    // NUL-delimited numstat uses an empty path field before the old and new names.
                    Next(records);
                    (path, pathTruncated) = Next(records);
                }
                if (pathTruncated || !positions.TryGetValue(path, out int index)) continue;

                bool binary = entry[0] == '-';
                int added = binary ? 0 : Count(entry.AsSpan(0, firstTab));
                int removed = binary ? 0 : Count(entry.AsSpan(firstTab + 1, secondTab - firstTab - 1));
                files[index] = files[index] with { Additions = added, Deletions = removed, Binary = binary };
            }
        }
        return new(files.ToArray(), positions, truncated, size);
    }

    private static int Count(ReadOnlySpan<char> value) =>
        int.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out int count) ? count : int.MaxValue;

    // NUL-delimited raw metadata gives exact paths (including quotes and
    // newlines) in patch order. One bounded Git invocation for a whole range.
    internal static IEnumerable<(string Path,string Patch)> MethodPatches(GitSource git,string from,string to,int limit)
    {
        var (output,truncated)=git.RunLimited(limit,[..DiffArgs(to,from,true),"--raw","-z","--patch","--unified=3",
            "--src-prefix=a/","--dst-prefix=b/","--",":(top,icase,glob)**/*.cs"]);
        if (truncated) yield break;
        int split=output.IndexOf("\0\0",StringComparison.Ordinal);
        if (split<0) yield break;
        var fields=output[..split].Split('\0');
        var patches=output[(split+2)..].Split("\ndiff --git ",StringSplitOptions.None);
        var paths=new List<string>();
        for (int i=0;i<fields.Length;)
        {
            string metadata=fields[i++];
            if (!metadata.StartsWith(':') || i>=fields.Length) yield break;
            char status=metadata[metadata.LastIndexOf(' ')+1];
            if (status=='R') i++;
            if (i>=fields.Length || status is not ('R' or 'M' or 'A' or 'D')) yield break;
            paths.Add(fields[i++]);
        }
        if (paths.Count!=patches.Length) yield break;
        for (int i=0;i<paths.Count;i++) yield return (paths[i],patches[i]);
    }

    private static string[] DiffArgs(string hash, string? parent, bool renames)
    {
        string[] args = ["--no-literal-pathspecs", "diff-tree", "-r", "--no-commit-id", "--no-color",
            "--no-ext-diff", "--no-textconv", "--no-relative", "--ignore-submodules=none",
            renames ? "--find-renames" : "--no-renames"];
        return parent == null ? [..args, "--root", hash] : [..args, parent, hash];
    }

    private static string ExactPathspec(string path)
    {
        var pattern = new StringBuilder(":(top,glob)");
        for (int index = 0; index < path.Length; index++)
        {
            char character = path[index];
            // The first escape forces a whole-path match even when the file name has no glob characters.
            if (index == 0 || character is '\\' or '*' or '?' or '[') pattern.Append('\\');
            pattern.Append(character);
        }
        return pattern.ToString();
    }

    private static (string Value, bool Truncated) Next(IEnumerator<(string Value, bool Truncated)> records) =>
        records.MoveNext() ? records.Current : throw new IOException("Incomplete Git review output.");

    public static string Resolve(GitSource git, string sha, string id)
    {
        ValidateSnapshot(sha);
        if (id.Length < 4 || id.Length > sha.Length || !id.All(char.IsAsciiHexDigit))
            throw new ArgumentException("A hexadecimal commit ID is required.", nameof(id));
        string hash;
        try { hash = git.Resolve(id); }
        catch (InvalidOperationException) { throw new KeyNotFoundException("The commit ID could not be resolved."); }
        if (!hash.StartsWith(id, StringComparison.OrdinalIgnoreCase) || !git.IsAncestor(hash, sha))
            throw new KeyNotFoundException("The commit is outside this snapshot's history.");
        return hash;
    }

    private static void ValidateSnapshot(string sha)
    {
        if (sha.Length is not (40 or 64) || !sha.All(char.IsAsciiHexDigit))
            throw new ArgumentException("A full hexadecimal snapshot SHA is required.", nameof(sha));
    }

    internal static void ValidatePath(string path)
    {
        if (path.Length is 0 or > 8192 || path.Contains('\0') || path.Split('/').Any(segment => segment is "" or "." or ".."))
            throw new ArgumentException("A repository-relative Git path is required.", nameof(path));
    }

    private static string Clean(string value) =>
        string.Concat(value.ReplaceLineEndings("\n").Where(c => !char.IsControl(c) || c is '\n' or '\t')).Trim();
}
