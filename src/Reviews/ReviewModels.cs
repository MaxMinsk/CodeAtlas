using System.Globalization;
using System.Text.RegularExpressions;

record ReviewFile(string Path,string? PreviousPath,string Status,int Additions,int Deletions,
    string? Patch=null,bool Truncated=false,bool Binary=false,string? ContentId=null);
record PullPage(PullItem[] Items,int Total,bool More,string[] Authors);
record PullItem(int Number,string Title,string Author,string State,bool Draft,string Date,string Url,long? AvatarId=null);
record PullDetails(PullItem Pull,string Body,string Base,string Head,string HeadSha,ReviewFile[] Files,
    ReviewComment[] Comments,bool Truncated,bool CanComment,string? AccountId=null,string? Reviewer=null,long? ReviewerAvatarId=null,
    string? ReadOnlyReason=null,string? DiffKey=null,bool FilesReused=false,string? BaseSha=null);
record ReviewComment(long Id,string Author,string Body,string Path,int? Line,string Side,string Date,string Url,
    long? InReplyToId=null,int? OriginalLine=null,bool Outdated=false,bool FileLevel=false,long? AvatarId=null);
record CommentRequest(string Head,string Path,int Line,string Side,string Body,string? AccountId=null);
record DecisionRequest(string Head,string Event,string? Body,string AccountId,string Reviewer);
record ReplyRequest(string Head,long CommentId,string Body,string? AccountId=null);

// One reader per page stream. The UI only sees counts, never patch contents.
sealed class PullReadProgress
{
    public volatile string Stage="details";
    public volatile int Files,Comments,TotalFiles,TotalComments;
    public object Snapshot() => new { Stage,Files,Comments,TotalFiles,TotalComments };
}

sealed class ReviewException(int status,string message,bool retryable=false) : Exception(message)
{
    public int Status => status;
    public bool Retryable => retryable;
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
