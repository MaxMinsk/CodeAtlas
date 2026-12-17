using System.Diagnostics;
using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;

record Annotation(string Sha, string Author, string Date, string Message);
record Revision(string Sha, string Author, string Date, string Message);

sealed class DemoGit(string directory)
{
    public string Run(params string[] args) => Execute(null, null, args);

    private string Execute(string? author, string? date, params string[] args)
    {
        var info = new ProcessStartInfo("git")
        {
            WorkingDirectory = directory, RedirectStandardOutput = true,
            RedirectStandardError = true, StandardOutputEncoding = Encoding.UTF8,
            UseShellExecute = false, CreateNoWindow = true
        };
        foreach (var arg in args) info.ArgumentList.Add(arg);
        if (author != null)
        {
            foreach (var role in new[] { "AUTHOR", "COMMITTER" })
            {
                info.Environment[$"GIT_{role}_NAME"] = author;
                info.Environment[$"GIT_{role}_EMAIL"] = author.Replace(" ", ".") + "@example.invalid";
                info.Environment[$"GIT_{role}_DATE"] = date;
            }
        }
        using var proc = Process.Start(info)!;
        var error = proc.StandardError.ReadToEndAsync();
        string result = proc.StandardOutput.ReadToEnd();
        proc.WaitForExit();
        if (proc.ExitCode != 0) throw new InvalidOperationException(error.Result);
        return result.ReplaceLineEndings("\n");
    }

    public void Seed(string template)
    {
        if (Directory.Exists(Path.Combine(directory, ".git"))) return;
        Directory.CreateDirectory(directory);
        Run("init", "-b", "develop");
        Run("config", "core.autocrlf", "false");
        foreach (var source in Directory.EnumerateFiles(template, "*", SearchOption.AllDirectories))
        {
            string path = Path.GetRelativePath(template, source).Replace('\\','/');
            if (path.Split('/').Any(p => p is "bin" or "obj" or ".git")) continue;
            if (Path.GetExtension(source) is not (".cs" or ".csproj" or ".slnx")) continue;
            var dest = Path.Combine(directory, path);
            Directory.CreateDirectory(Path.GetDirectoryName(dest)!);
            File.WriteAllText(dest, File.ReadAllText(source).ReplaceLineEndings("\n"));
        }
        File.WriteAllText(Path.Combine(directory, ".gitignore"), "bin/\nobj/\n");
        void Commit(string who, int day, string message)
        {
            Run("add", ".");
            Execute(who, $"2026-12-{day:00}T12:00:00+03:00", "commit", "--no-gpg-sign", "-m", message);
        }
        string service = Path.Combine(directory, "Starfall.Core/Combat/DamageService.cs");
        string current = File.ReadAllText(service);
        string basic = current.Replace("using Starfall.Core.Events;\n", "")
            .Replace("    private readonly EventBus _events;\n\n", "")
            .Replace("        _events = events;", "")
            .Replace("DamageService(EventBus events)", "DamageService(Starfall.Core.Events.EventBus events)")
            .Replace("        _events.Publish(new DamageEvent(target, damage));\n", "");
        string WithoutArmor(string code) => Regex.Replace(code, @"        // Armor[^\n]*\n        var damage =[^\n]*", "        var damage = amount;");
        string WithoutGuard(string code) => Regex.Replace(code, @"        if \(target.IsDead[^\n]*\n            return 0;\n\n", "");
        File.WriteAllText(service, WithoutGuard(WithoutArmor(basic)));
        Commit("Alex Morgan", 2, "Add core combat and character systems");
        File.WriteAllText(service, WithoutGuard(WithoutArmor(current)));
        Commit("Mia Chen", 5, "Publish damage events through the event bus");
        File.WriteAllText(service, WithoutArmor(current));
        Commit("Noah Kim", 9, "Skip invalid damage and defeated targets");
        File.WriteAllText(service, current);
        Commit("Sofia Rossi", 14, "Account for armor when calculating damage");
    }

    public Revision[] History(string sha) =>
        Run("log", "-30", "--format=%h%x09%an%x09%as%x09%s", sha).Split('\n', StringSplitOptions.RemoveEmptyEntries)
            .Select(line => line.Split('\t', 4)).Select(p => new Revision(p[0],p[1],p[2],p[3])).ToArray();

    public List<Annotation> Blame(string sha, string file)
    {
        List<Annotation> rows = [];
        string id = "", author = "", date = "", message = "";
        foreach (var line in Run("blame", "--line-porcelain", sha, "--", file).Split('\n'))
        {
            if (line.StartsWith('\t')) rows.Add(new(id, author, date, message));
            else if (line.StartsWith("author ")) author = line[7..];
            else if (line.StartsWith("author-time "))
                date = DateTimeOffset.FromUnixTimeSeconds(long.Parse(line[12..])).ToString("dd MMM", CultureInfo.InvariantCulture);
            else if (line.StartsWith("summary ")) message = line[8..];
            else if (line.Length > 40 && line[40] == ' ') id = line[..7];
        }
        return rows;
    }
}
