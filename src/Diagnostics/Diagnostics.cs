using Microsoft.CodeAnalysis;
using System.Globalization;

record ErrorExample(string File, int Line, int Column, string Message);
enum MissingKind { Unknown, Source, Package, Engine, Framework, Other }
record ErrorSite(string File,int Line,int Column,string MessageId);
record ErrorGroup(string Code, int Count, ErrorExample[] Examples, Dictionary<MissingKind,int>? Missing=null,
    [property:System.Text.Json.Serialization.JsonIgnore(Condition=System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    ErrorSite[]? Sites=null);

sealed class ErrorSummary(bool captureSites=false)
{
    private sealed class Bucket
    {
        public int Count;
        public Dictionary<MissingKind,int>? Missing;
        public void Track(MissingKind kind,int count)
        {
            Missing??=[];
            Missing[kind]=Missing.GetValueOrDefault(kind)+count;
        }
        public readonly List<ErrorExample> Examples = [];
        public List<ErrorSite>? Sites;
    }
    private readonly Dictionary<string,Bucket> groups = [];

    // Keep counts for every error, but never hold Roslyn Diagnostics (or their trees).
    public void Add(Diagnostic error, string file, MissingKind? missing=null)
    {
        lock (groups)
        {
            if (!groups.TryGetValue(error.Id,out var group)) groups[error.Id]=group=new();
            group.Count++;
            if (missing.HasValue) group.Track(missing.Value,1);
            bool capture=captureSites&&group.Count<=2048;
            if (!capture&&group.Examples.Count>=3) return;
            var message=error.GetMessage(CultureInfo.InvariantCulture);
            var pos=error.Location.GetLineSpan().StartLinePosition;
            if(capture){
                var digest=System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(message));
                (group.Sites??=[]).Add(new(file,pos.Line+1,pos.Character+1,Convert.ToHexString(digest,0,12)));
            }
            if(group.Examples.Count>=3)return;
            if (message.Length>320) message=message[..320]+"…";
            if (group.Examples.Any(e=>e.Message==message)) return;
            group.Examples.Add(new(file,pos.Line+1,pos.Character+1,message));
        }
    }

    public void Merge(IEnumerable<ErrorGroup> errors)
    {
        lock (groups)
        foreach (var error in errors)
        {
            if (!groups.TryGetValue(error.Code,out var group)) groups[error.Code]=group=new();
            group.Count += error.Count;
            if (error.Missing!=null)
                foreach (var (kind,count) in error.Missing) group.Track(kind,count);
            foreach (var example in error.Examples)
            {
                if (group.Examples.Count>=3) break;
                if (!group.Examples.Any(x=>x.Message==example.Message)) group.Examples.Add(example);
            }
        }
    }

    public ErrorGroup[] Snapshot()
    {
        lock(groups)
            return groups.OrderByDescending(pair=>pair.Value.Count).ThenBy(pair=>pair.Key)
                .Select(pair=>new ErrorGroup(pair.Key,pair.Value.Count,pair.Value.Examples.ToArray(),
                    pair.Value.Missing==null?null:new(pair.Value.Missing),pair.Value.Sites?.ToArray())).ToArray();
    }
}
