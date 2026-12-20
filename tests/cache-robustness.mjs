// Exercise production snapshot writes without starting Git, the server, or Unity.
import {execFileSync} from 'node:child_process'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'

const dll=resolve(process.argv[2]??'bin/Release/net10.0/CodeAtlas.dll')
const root=mkdtempSync(join(tmpdir(),'CodeAtlas cache locks '))
try{
  writeFileSync(join(root,'NuGet.Config'),'<configuration><packageSources><clear/></packageSources></configuration>')
  writeFileSync(join(root,'Test.csproj'),`<Project Sdk="Microsoft.NET.Sdk">
    <PropertyGroup><TargetFramework>net10.0</TargetFramework><OutputType>Exe</OutputType>
      <ImplicitUsings>enable</ImplicitUsings><Nullable>enable</Nullable></PropertyGroup>
    </Project>`)
  writeFileSync(join(root,'Program.cs'),`using System.Reflection;
using System.Security.Cryptography;
using System.Text;
Console.SetOut(TextWriter.Null);
var atlas=Assembly.LoadFrom(args[0]);
Type Model(string name)=>atlas.GetType(name,true)!;
object New(string name,params object?[] values)=>Activator.CreateInstance(Model(name),values)!;
string? Get(object target,string name)=>(string?)target.GetType().GetProperty(name)!.GetValue(target);
void Check(bool condition,string label){ if (!condition) throw new Exception(label); }
string Key(string path)=>Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(path)))[..24];
var cache=Path.GetFullPath("cache");
var options=New("Options");
Model("Options").GetProperty("CacheDir")!.SetValue(options,cache);
var repo=Path.GetFullPath("Game");
var git=New("GitSource",repo);
var alias=New("GitSource",Path.GetFullPath("GAME"));
var slash=New("GitSource",repo+Path.DirectorySeparatorChar);
string Sha(char c)=>new(c,40);
object Store(object source,char c,object? parent=null)=>New("SnapshotStore",source,options,Sha(c),null,parent);
string? Profile(object g)=>Get(Store(g,'1'),"Profile");
bool win=OperatingSystem.IsWindows();
Check(Get(git,"Root")==repo,"Git path must keep its case");
Check(Get(git,"RepositoryKey")==Key(win?repo.ToUpperInvariant():repo),"canonical key");
Check(Get(git,"PreviousRepositoryKey")== (win?Key(repo):null),"previous preferences key");
Check(Profile(git)==Profile(slash) && Get(git,"RepositoryKey")==Get(slash,"RepositoryKey"),"trailing slash");
Check((Profile(git)==Profile(alias))==win,"profile path case");
Check((Get(git,"RepositoryKey")==Get(alias,"RepositoryKey"))==win,"repository path case");

var save=Model("SnapshotStore").GetMethod("Save")!;
var parent=New("CodeIndex",Sha('1'));
Model("CodeIndex").GetProperty("Profile")!.SetValue(parent,Profile(git));
save.Invoke(Store(git,'1'),[parent]);
void Publish(char id,object? basis=null)=>save.Invoke(Store(git,id,basis),[New("CodeIndex",Sha(id))]);
string[] Files(string pattern)=>Directory.GetFiles(cache,pattern,SearchOption.AllDirectories);
Parallel.ForEach("22334455",c=>Publish(c));
Check(Files("*.atlas").Length==3,"retention across simultaneous writers");

// Simulate a second process trimming a busy cache for longer than 500 ms.
var deltas=Directory.CreateDirectory(Path.Combine(cache,"review-deltas")).FullName;
FileStream Hold()=>new(Path.Combine(deltas,"eviction.lock"),FileMode.OpenOrCreate,FileAccess.Write,FileShare.None);
Task writer;
using (Hold())
{
    writer=Task.Run(()=>Publish('6',parent));
    Check(SpinWait.SpinUntil(()=>Files("*.tmp").Length>0,5000),"writer started");
    Thread.Sleep(800);
    Check(!writer.IsCompleted && Files("*.delta").Length==0,"writer should wait for the lock");
}
await writer;
using (Hold())
{
    try { Publish('7',parent); throw new Exception("lock should time out"); }
    catch (TargetInvocationException e) when (e.InnerException is IOException) {}
    Check(Files("*.tmp").Length==0 && Files("*.delta").Length==1,"timed-out write leaked a file");
}
Parallel.ForEach("6778",c=>Publish(c,parent));
Check(Files("*.delta").Length==3,"all deltas published");
foreach (var f in Files("*.atlas").Concat(Files("*.delta")))
{
    var bytes=File.ReadAllBytes(f);
    Check(bytes.AsSpan(0,32).SequenceEqual(SHA256.HashData(bytes.AsSpan(32))),"complete snapshot");
}
var blocked=Path.Combine(Path.GetDirectoryName(Files("*.delta")[0])!,Sha('9')+".delta");
Directory.CreateDirectory(blocked);
try { Publish('9',parent); throw new Exception("expected failed publication"); }
catch (TargetInvocationException e) when (e.InnerException is IOException or UnauthorizedAccessException) {}
Check(Files("*.tmp").Length==0 && Directory.Exists(blocked),"only unpublished temporary files removed");
Check(Files("*.atlas").Length==3 && Files("*.delta").Length==3,"successful writes still present");`)
  execFileSync('dotnet',['run','-c','Release','--project','Test.csproj','--',dll],{cwd:root,stdio:'inherit',timeout:60000})
  console.log('PASS canonical clone keys, concurrent snapshots, slow delta lock, timeout recovery and failed write cleanup')
}finally{rmSync(root,{recursive:true,force:true,maxRetries:3})}
