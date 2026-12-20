internal static class DirectoryPaths
{
    // Resolve parent links too. Git's --show-toplevel can use /private/var
    // while the folder picker on macOS returns /var for the same checkout.
    internal static string Resolve(string path)
    {
        string resolved = Path.GetPathRoot(path)!;
        foreach (string name in path[resolved.Length..].Split(Path.DirectorySeparatorChar, StringSplitOptions.RemoveEmptyEntries))
        {
            resolved = Path.Combine(resolved, name);
            if (Directory.Exists(resolved) && new DirectoryInfo(resolved).ResolveLinkTarget(true) is { } target)
                resolved = target.FullName;
        }
        return resolved;
    }
}
