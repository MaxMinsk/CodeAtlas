using System.Globalization;
using System.Text.RegularExpressions;

record ReviewFile(string Path,string? PreviousPath,string Status,int Additions,int Deletions,
    string? Patch=null,bool Truncated=false,bool Binary=false);
record PullPage(PullItem[] Items,int Total,bool More,string[] Authors);
record PullItem(int Number,string Title,string Author,string State,bool Draft,string Date,string Url);
record PullDetails(PullItem Pull,string Body,string Base,string Head,string HeadSha,ReviewFile[] Files,
    ReviewComment[] Comments,bool Truncated,bool CanComment);
record ReviewComment(long Id,string Author,string Body,string Path,int? Line,string Side,string Date,string Url);
record CommentRequest(string Head,string Path,int Line,string Side,string Body);

sealed class ReviewException(int status,string message) : Exception(message)
{
    public int Status => status;
}

static partial class ReviewDiff
{
    [GeneratedRegex(@"^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@")]
    private static partial Regex Hunk();

    public static bool Valid(string? patch,int line,string side)
    {
        if (line<1 || side is not ("LEFT" or "RIGHT") || patch==null) return false;
        int old=0, current=0;
        bool hunk=false;
        foreach (var row in patch.Split('\n'))
        {
            if (row.StartsWith("@@",StringComparison.Ordinal))
            {
                var match=Hunk().Match(row);
                hunk=match.Success && int.TryParse(match.Groups[1].Value,CultureInfo.InvariantCulture,out old)
                    && int.TryParse(match.Groups[2].Value,CultureInfo.InvariantCulture,out current);
                continue;
            }
            if (!hunk || row.Length==0) continue;
            if (row[0]=='-' && side=="LEFT" && old==line) return true;
            if (row[0] is '+' or ' ' && side=="RIGHT" && current==line) return true;
            if (row[0] is '-' or ' ') old++;
            if (row[0] is '+' or ' ') current++;
        }
        return false;
    }
}
