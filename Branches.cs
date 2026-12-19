static class Branches
{
    private const string LocalPrefix = "refs/heads/";
    private const string RemotePrefix = "refs/remotes/";
    private const string OriginPrefix = RemotePrefix + "origin/";
    private const string RefFormat = "--format=%(refname)%00%(symref)%00%(objectname)%00%(objecttype)";
    private sealed record Branch(string Name,bool Remote,string Sha,string Author,string Date,string Message,bool CheckedOut);

    public static void Map(WebApplication app,GitSource git,Func<string,bool> available)
    {
        app.MapGet("/api/branches",(string sha,CancellationToken token)=>Task.Run<IResult>(()=>
        {
            if (!available(sha)) return Results.Json(new { error="Snapshot changed. Reload the page." },statusCode:409);
            try { return Results.Ok(Read(git)); }
            catch (Exception e) when (e is InvalidOperationException or IOException)
            {
                return Results.Json(new { error="Could not read local Git branches." },statusCode:502);
            }
        },token));
    }

    public static string Resolve(GitSource git,string name,bool remote,string id)
    {
        if (name.Length is >0 and <=4096 && id.Length is 40 or 64 && id.All(char.IsAsciiHexDigit) &&
            (!remote || name.StartsWith("origin/",StringComparison.Ordinal)) &&
            !name.Any(c=>c<=' ' || c is '\x7F' or '~' or '^' or ':' or '?' or '*' or '[' or '\\'))
        {
            string reference=(remote?RemotePrefix:LocalPrefix)+name;
            var (output,limited)=git.RunLimited(16*1024,"for-each-ref","--count=1",RefFormat,"--",reference);
            var fields=output.TrimEnd('\r','\n').Split('\0');
            if (!limited && fields.Length==4 && fields[0]==reference && IsBranch(fields,remote) &&
                string.Equals(fields[2],id,StringComparison.OrdinalIgnoreCase)) return fields[2];
        }
        throw new ReviewException(409,"The branch changed or is no longer available. Refresh the branch list.");
    }

    private static Branch[] Read(GitSource git)
    {
        const string format=RefFormat+"%00%(HEAD)%00%(authorname)%00%(authordate:short)%00%(subject)";
        var (output,limited)=git.RunLimited(2*1024*1024,"for-each-ref","--sort=refname",format,"--",LocalPrefix,OriginPrefix);
        if (limited) throw new IOException("The local branch list exceeds its size limit.");
        var branches=new List<Branch>();
        foreach (string line in output.Split('\n',StringSplitOptions.RemoveEmptyEntries))
        {
            string[] fields=line.Split('\0',8);
            if (fields.Length!=8) continue;
            string reference=fields[0];
            bool remote=reference.StartsWith(OriginPrefix,StringComparison.Ordinal);
            if (!IsBranch(fields,remote)) continue;

            branches.Add(new(reference[(remote?RemotePrefix:LocalPrefix).Length..],remote,fields[2],
                Clean(fields[5]),fields[6],Clean(fields[7]),fields[4]=="*"));
        }
        return branches.ToArray();
    }

    private static bool IsBranch(string[] fields,bool remote) => fields[3]=="commit" &&
        (remote ? fields[1].Length==0 && fields[0].StartsWith(OriginPrefix,StringComparison.Ordinal)
                : fields[0].StartsWith(LocalPrefix,StringComparison.Ordinal));

    private static string Clean(string text) => string.Concat(text.Where(c=>!char.IsControl(c) || c=='\t')).Trim();
}
