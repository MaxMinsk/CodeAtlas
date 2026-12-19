using System.Globalization;

record FileVersion(string Sha, string? Parent, string Path, string? PreviousPath,
    string Author, string Date, string Message, string Status);

static class FileHistory
{
    private const int PatchLimit = 128 * 1024;

    public static IEnumerable<FileVersion> List(GitSource git, string tip, string? exclude, string path,
        int offset, CancellationToken token, IReadOnlySet<string>? members = null, Action<string>? onBoundary = null)
    {
        ValidateSha(tip);
        if (exclude != null) ValidateSha(exclude);
        CommitReview.ValidatePath(path);
        ArgumentOutOfRangeException.ThrowIfNegative(offset);
        token.ThrowIfCancellationRequested();

        // Let Git prune merge parents that didn't contribute to this file.
        // A global --follow also walks unrelated side histories, where a
        // shallow boundary can look like the creation of every file.
        int emitted = 0;
        while (true)
        {
            FileVersion? rename = null;
            foreach (var version in PathChanges(git, tip, exclude, path, token))
            {
                if (version.Parent == null && git.IsHistoryBoundary(version.Sha))
                {
                    onBoundary?.Invoke(version.Sha);
                    continue;
                }
                // Follow the path even across skipped pages or non-member commits.
                if (version.PreviousPath != null) rename = version;
                if (members == null || members.Contains(version.Sha))
                {
                    if (offset > 0) offset--;
                    else
                    {
                        yield return version;
                        if (++emitted > CommitReview.PageSize) yield break;
                    }
                }
                if (rename != null) break;
            }
            if (rename?.Parent == null) yield break;
            tip = rename.Parent;
            path = rename.PreviousPath!;
        }
    }

    private static string? RenameSource(GitSource git, string sha, string path, CancellationToken token)
    {
        // Only inspect the single commit that introduced this path.
        var fields = git.ReadNulFields(token, "--literal-pathspecs", "diff-tree", "--follow", "--find-renames",
            "--no-commit-id", "-r", "--name-status", "-z", "--no-ext-diff", "--no-textconv", "--no-color",
            "--no-relative", sha, "--", path).Select(f => f.Value).ToArray();
        if (fields.Length != 3 || fields[0] is not ['R' or 'C', ..] || fields[2] != path) return null;
        CommitReview.ValidatePath(fields[1]);
        return fields[1];
    }

    private static IEnumerable<FileVersion> PathChanges(GitSource git, string tip, string? exclude,
        string path, CancellationToken token)
    {
        string range = exclude == null ? tip : exclude + ".." + tip;
        // Combined diffs include conflict resolutions while omitting merges
        // that simply took one parent's file unchanged.
        using var fields = git.ReadNulFields(token, "--literal-pathspecs", "log", "--no-follow", "--no-renames",
            "--root", "--cc", "--combined-all-paths",
            "--no-ext-diff", "--no-textconv", "--no-color", "--no-relative", "--name-status",
            "--no-notes", "--no-show-signature", "--encoding=UTF-8", "-z",
            "--format=@%H%x00%P%x00%an%x00%aI%x00%s", range, "--", path).GetEnumerator();
        string Next() => fields.MoveNext() ? fields.Current.Value : throw new IOException("Incomplete Git file history.");
        FileVersion? commit = null;
        int parentCount = 0;
        while (fields.MoveNext())
        {
            token.ThrowIfCancellationRequested();
            string field = fields.Current.Value.TrimStart('\n', '\r');
            if (field.StartsWith('@'))
            {
                string[] parents = Next().Split(' ', StringSplitOptions.RemoveEmptyEntries);
                parentCount = parents.Length;
                commit = new(field[1..], parents.FirstOrDefault(), path, null, Clean(Next()), Next(), Clean(Next()), "");
                continue;
            }
            if (field.Length == 0) continue;
            if (commit == null) throw new IOException("Missing Git file history header.");

            char kind = field[0];
            // A combined diff gives one path per parent, followed by the
            // final path. The default comparison uses the first parent.
            if (parentCount > 1)
                for (int i = 0; i < parentCount; i++) Next();
            string current = Next();
            // A literal Git path can also match descendants if a directory
            // occupied the file's path in a different revision.
            if (current != path) continue;
            string? previous = kind == 'A' && parentCount == 1 ? RenameSource(git, commit.Sha, path, token) : null;
            string status = previous != null ? "renamed" : kind switch { 'A' => "added", 'D' => "removed", _ => "modified" };
            yield return commit with { PreviousPath = previous, Status = status };
        }
    }

    public static ReviewFile Compare(GitSource git, string? from, string beforePath, string to, string path)
    {
        if (from != null) ValidateSha(from);
        ValidateSha(to);
        CommitReview.ValidatePath(beforePath);
        CommitReview.ValidatePath(path);
        bool before = from != null && HasBlob(git, from, beforePath);
        bool after = HasBlob(git, to, path);
        if (!before && !after) return new(path, null, "unchanged", 0, 0);

        // Explicit blob pairs compare only these two versions, even when
        // Git would no longer detect a rename between distant commits.
        string[] revisions;
        if (before && after)
            revisions = [from + ":" + beforePath, to + ":" + path, "--"];
        else
        {
            // An empty tree works with either repository object format, and
            // avoids including a replacement file/directory at the old path.
            string empty = git.Run("hash-object", "-t", "tree", "--stdin").Trim();
            revisions = after ? [empty, to, "--", path] : [from!, empty, "--", beforePath];
        }
        string? previous = before && after && beforePath != path ? beforePath : null;
        string status = !before ? "added" : !after ? "removed" : previous != null ? "renamed" : "modified";
        var (output, truncated) = git.RunLimited(PatchLimit, ["--literal-pathspecs", "diff",
            "--no-ext-diff", "--no-textconv", "--no-color", "--no-relative", "--no-renames",
            "--src-prefix=a/", "--dst-prefix=b/", "--numstat", "-z", "--patch", "--unified=3", ..revisions]);
        if (output.Length == 0) return new(path, previous, previous == null ? "unchanged" : "renamed", 0, 0);

        // Git separates NUL-delimited statistics from the patch with an
        // extra NUL. Parse totals before truncating, including for binary files.
        int end = output.IndexOf("\0\0", StringComparison.Ordinal);
        if (end < 0) throw new IOException("Incomplete Git file statistics.");
        string[] stats = output[..end].Split('\t', 3);
        if (stats.Length != 3) throw new IOException("Invalid Git file statistics.");
        string resultPath = after ? path : beforePath;
        if (stats[0] == "-") return new(resultPath, previous, status, 0, 0, Binary: true);
        string patch = output[(end + 2)..];
        if (truncated) patch = patch[..(patch.LastIndexOf('\n') + 1)];
        return new(resultPath, previous, status, int.Parse(stats[0], CultureInfo.InvariantCulture),
            int.Parse(stats[1], CultureInfo.InvariantCulture), patch, truncated);
    }

    internal static bool HasBlob(GitSource git, string sha, string path)
    {
        string entry = git.Run("--literal-pathspecs", "ls-tree", "-z", "--full-tree", sha, "--", path);
        int tab = entry.IndexOf('\t');
        return tab >= 0 && entry[..tab].Contains(" blob ", StringComparison.Ordinal) && entry[(tab + 1)..] == path + "\0";
    }

    private static void ValidateSha(string sha)
    {
        if (sha.Length is not (40 or 64) || !sha.All(char.IsAsciiHexDigit))
            throw new ArgumentException("A full hexadecimal snapshot SHA is required.", nameof(sha));
    }

    private static string Clean(string value) => string.Concat(value.Where(c => !char.IsControl(c) || c == '\t')).Trim();
}
