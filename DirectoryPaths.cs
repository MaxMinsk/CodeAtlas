internal static class DirectoryPaths
{
    // Resolve parent links too. Git's --show-toplevel can use /private/var
    // while the folder picker on macOS returns /var for the same checkout.
    internal static string Resolve(string path) => Resolve(path, 40);

    private static string Resolve(string path, int remaining)
    {
        string resolved = Path.GetPathRoot(path)!;
        foreach (string name in path[resolved.Length..].Split(Path.DirectorySeparatorChar, StringSplitOptions.RemoveEmptyEntries))
        {
            resolved = Path.Combine(resolved, name);
            if (!Directory.Exists(resolved) || new DirectoryInfo(resolved).ResolveLinkTarget(false) is not { } target)
                continue;
            // An absolute target can introduce a second alias in its parents.
            if (remaining == 0) throw new IOException("Too many directory links.");
            resolved = Resolve(target.FullName, remaining - 1);
        }
        return resolved;
    }
}
