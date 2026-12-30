// Run dotnet build -c Release, then node tests/reviews.mjs [path/to/CodeAtlas.dll].
import assert from 'node:assert/strict'
import {execFileSync, spawn} from 'node:child_process'
import {once} from 'node:events'
import {copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {testPort} from './loopback.mjs'
import {tmpdir} from 'node:os'
import {delimiter, join} from 'node:path'
import {setTimeout as pause} from 'node:timers/promises'
import {avatar} from '../wwwroot/avatars.js'
import {report} from './diagnostics-zip.mjs'

const temp=mkdtempSync(join(tmpdir(),'CodeAtlas reviews '))
const repo=join(temp,'repo')
const bin=join(temp,'bin')
const calls=join(temp,'calls.log')
const cache=join(temp,'cache')
const gitTrace=join(temp,'git-trace.log')
const repository='Fixture/Game'
const atlas=process.argv.slice(2).find(arg=>arg!=='--follow')??'bin/Release/net10.0/CodeAtlas.dll'
let primary,head,onDemandFirst,onDemandHead,updatedHead
const follow=process.argv.includes('--follow')
const env=Object.fromEntries(Object.keys(process.env)
  .filter(key=>!/^(GH_|GITHUB_|GIT_CONFIG|GIT_DIR$|GIT_WORK_TREE$|HTTP_PROXY$|HTTPS_PROXY$|ALL_PROXY$|NO_PROXY$)/i.test(key))
  .map(key=>[key,process.env[key]]))
const pathKey=Object.keys(env).find(key=>key.toLowerCase()==='path')??'PATH'
env[pathKey]=[bin,env[pathKey]].join(delimiter)
Object.assign(env,{
  GH_CONFIG_DIR:join(temp,'config'), GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:join(temp,'gitconfig'),
  GIT_ALLOW_PROTOCOL:'file', HTTP_PROXY:'http://127.0.0.1:1', HTTPS_PROXY:'http://127.0.0.1:1',
  ALL_PROXY:'http://127.0.0.1:1', NO_PROXY:'127.0.0.1', REVIEW_FIXTURE_LOG:calls
})

function prepareFixture(){
  mkdirSync(repo)
  mkdirSync(env.GH_CONFIG_DIR)
  writeFileSync(calls,'')
  const git=(...args)=>execFileSync('git',args,{cwd:repo,env,stdio:'pipe'})
  function commit(message){
    git('add','Game.cs','Settings.json')
    git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--no-gpg-sign','-qm',message)
    return git('rev-parse','HEAD').toString().trim()
  }
  git('init','-b','develop')
  git('remote','add','origin','https://github.com/'+repository+'.git')
  writeFileSync(join(repo,'Game.cs'),'public class Game { }\n')
  writeFileSync(join(repo,'Settings.json'),'{"version":"develop"}')
  primary=commit('Start')
  git('switch','-c','fixture-pr')
  writeFileSync(join(repo,'Game.cs'),'public class Game { int Score; }\n')
  head=commit('Monitored PR')
  writeFileSync(join(repo,'Game.cs'),'public class Game { int HighScore; }\n')
  updatedHead=commit('Push another commit to the monitored PR')
  git('switch','-c','fixture-on-demand','develop')
  writeFileSync(join(repo,'Game.cs'),'public class Game { int Coins; int Points() => Coins; }\n')
  onDemandFirst=commit('Introduce coins')
  writeFileSync(join(repo,'Game.cs'),'public class Game { int Bonus; int Points() => Bonus; }\n')
  writeFileSync(join(repo,'Settings.json'),'{"version":"PR"}')
  onDemandHead=commit('On-demand PR')
  git('switch','develop')
  git('update-ref','refs/pull/8/head',onDemandHead)
  env.REVIEW_FIXTURE_PRIMARY=primary
  env.REVIEW_FIXTURE_FIRST=onDemandFirst
  env.REVIEW_FIXTURE_HEAD=head
  env.REVIEW_FIXTURE_UPDATE=join(temp,'pushed.sha')
  env.REVIEW_FIXTURE_ON_DEMAND_HEAD=onDemandHead
  writeFileSync(join(temp,'NuGet.Config'),'<configuration><packageSources><clear /></packageSources></configuration>')
  writeFileSync(join(temp,'gh.csproj'),'<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><OutputType>Exe</OutputType><ImplicitUsings>enable</ImplicitUsings></PropertyGroup></Project>')
  writeFileSync(join(temp,'Program.cs'),fakeGh)
  execFileSync('dotnet',['build','gh.csproj','-o',bin,'--configfile','NuGet.Config','--verbosity','quiet'],
    {cwd:temp,env,stdio:'pipe'})
  assert(existsSync(join(bin,process.platform==='win32'?'gh.exe':'gh')),'The fake gh executable is required.')
  const suffix=process.platform==='win32'?'.exe':''
  copyFileSync(join(bin,'gh'+suffix),join(bin,'git-credential-manager'+suffix))
  env.GIT_EXEC_PATH=bin
}

const fakeGh=String.raw`
using System.Text.Json;

void Log(string row) => File.AppendAllText(Environment.GetEnvironmentVariable("REVIEW_FIXTURE_LOG")!, row + "\n");
if(args.SequenceEqual(new[]{"--version"})){Console.WriteLine("gh version test");return 0;}
if(args.SequenceEqual(new[]{"github","list","--no-ui"})){Console.WriteLine("managed_org");return 0;}
if(args.Contains("--json") && args.Contains("hosts")){
    if(Environment.GetEnvironmentVariable("GH_TOKEN")!=null || Environment.GetEnvironmentVariable("GITHUB_TOKEN")!=null) return 1;
    if(!args.Last().Contains("[.login,.state]"))return 1;
    Console.WriteLine("octocat\tsuccess\nreviewer\tsuccess\nmanaged_org\tsuccess\nMANAGED_ORG\tsuccess\nexpired\terror\ninvalid/login\tsuccess");
    return 0;
}
if (args.SequenceEqual(new[] {"auth", "status", "--hostname", "github.com", "--active"}))
{
    Log("auth");
    if(Environment.GetEnvironmentVariable("REVIEW_FIXTURE_ANONYMOUS")=="1")return 1;
    return 0;
}
if (args.Length < 7 || args[0] != "api" || args[2] != "--hostname" || args[3] != "github.com") return 2;

const string repo = "repos/Fixture/Game";
const string url = "https://github.com/Fixture/Game/pull/7";
string sha = Environment.GetEnvironmentVariable("REVIEW_FIXTURE_HEAD")!;
string primary = Environment.GetEnvironmentVariable("REVIEW_FIXTURE_PRIMARY")!;
string first = Environment.GetEnvironmentVariable("REVIEW_FIXTURE_FIRST")!;
string onDemandSha = Environment.GetEnvironmentVariable("REVIEW_FIXTURE_ON_DEMAND_HEAD")!;
string update = Environment.GetEnvironmentVariable("REVIEW_FIXTURE_UPDATE")!;
bool newBase=File.Exists(update+".base");
if (File.Exists(update)) sha = File.ReadAllText(update);
string endpoint = Uri.UnescapeDataString(args[1]);
string method = args[6];
if (endpoint.StartsWith(repo+"/pulls/90") && int.TryParse(endpoint.Split('/').Last(),out var slow))
{
    File.WriteAllText(update+".waiting."+slow,"");
    for(int i=0;i<500 && !File.Exists(update+".release");i++)Thread.Sleep(20);
    Console.WriteLine("HTTP/2.0 502\n\nprivate-upstream-body");
    return 1;
}
if (!endpoint.Contains("/comments?")) Log(method + " " + endpoint);
var user = new { login = "octocat", id = 583231, avatar_url = "https://example.invalid/ignore-me" };
var updated_at = "2026-12-16T12:00:00Z";
var firstCommit = new { sha=first, author=user, parents=new[]{new { sha=primary }},
    commit=new { message="Introduce coins", author=new { name="Fixture",date=updated_at } } };
var lastCommit = new { sha=onDemandSha, author=user, parents=new[]{new { sha=first }},
    commit=new { message="On-demand PR", author=new { name="Fixture",date=updated_at } } };
var pull = new { number = 7, title = "Update Game", state = "open", draft = true, user = File.Exists(update+".other") ? user with {login="author"} : user, updated_at, html_url = url,
    requested_reviewers=new[]{new {login="OctoCat"}},
    body = "Review Game", changed_files = 2, review_comments = 4, head = new { sha, @ref = "feature" }, @base = new { sha=new string(newBase?'d':'c',40), @ref = "develop" } };
var comment = new { id = 11, user, body = "Fixture comment", path = "Game.cs", line = 1, side = "RIGHT",
    created_at = updated_at, html_url = url + "#discussion-diff-11" };

object result;
bool more = false;
int status = 200;
if (method == "GET" && endpoint=="user") result=File.Exists(update+".switch") ? new { login="reviewer" } : user;
else if (method == "GET" && endpoint==repo+"/pulls?state=open&per_page=1") result=new[]{pull};
else if (method=="GET" && endpoint==repo+"/commits/"+primary+"/pulls?per_page=100")
{
    var basis=new { repo=new { full_name="Fixture/Game" } };
    result=new object[]{
        new { number=4, @base=basis, state="open", merge_commit_sha=primary },
        new { number=5, @base=new { repo=new { full_name="Other/Repo" } }, merged_at=updated_at, merge_commit_sha=primary },
        new { number=6, @base=basis, merged_at="2026-10-01T10:00:00Z", merge_commit_sha=first },
        new { number=10, @base=basis, merged_at=updated_at, merge_commit_sha=primary }
    };
}
else if (method=="GET" && endpoint.StartsWith(repo+"/pulls/comments/"))
{
    int id=int.Parse(endpoint.Split('/').Last());
    result=new { id, pull_request_url="https://api.github.com/"+repo+"/pulls/"+(id==13?8:7),
        in_reply_to_id=id==12?11:(int?)null };
}
else if (method=="POST" && endpoint==repo+"/pulls/7/reviews" && args.Contains("--input"))
{
    using var document=JsonDocument.Parse(Console.In.ReadToEnd());
    var payload=document.RootElement;
    bool approve=payload.GetProperty("event").GetString()=="APPROVE";
    if(payload.GetProperty("commit_id").GetString()!=sha || (approve ? payload.TryGetProperty("body",out _) :
        payload.GetProperty("event").GetString()!="REQUEST_CHANGES" || payload.GetProperty("body").GetString()!="Please fix"))return 6;
    result=new {state=approve?"APPROVED":"CHANGES_REQUESTED",commit_id=sha};
    status=201;
}
else if (method=="POST" && endpoint==repo+"/pulls/7/comments/11/replies" && args.Contains("--input"))
{
    using var document=JsonDocument.Parse(Console.In.ReadToEnd());
    if(document.RootElement.GetProperty("body").GetString()!="Fixture reply")return 5;
    result=new { id=15, user, body="Fixture reply", in_reply_to_id=11, comment.path, comment.side, comment.line };
    status=201;
}
else if (method == "POST" && endpoint == repo + "/pulls/7/comments" && args.Contains("--input"))
{
    using var document = JsonDocument.Parse(Console.In.ReadToEnd());
    var payload = document.RootElement;
    if (payload.GetProperty("commit_id").GetString() != sha || payload.GetProperty("path").GetString() != "Game.cs"
        || payload.GetProperty("line").GetInt32() != 1 || payload.GetProperty("side").GetString() != "RIGHT"
        || payload.GetProperty("body").GetString() != "Fixture comment") return 3;
    result = comment;
    status = 201;
}
else if (method == "GET" && endpoint.StartsWith("search/issues?"))
{
    if (!endpoint.Contains("repo:Fixture/Game is:pr") || !endpoint.Contains("per_page=30&page=")) return 4;
    bool merged = endpoint.Contains("is:merged");
    bool closed = endpoint.Contains("is:closed is:unmerged");
    bool match = !endpoint.Contains("author:") || endpoint.Contains("author:octocat");
    if(endpoint.Contains("review-requested:@me") && endpoint.Contains("denied"))status=403;
    object item = new { pull.number, pull.title, state = closed || merged ? "closed" : "open",
        pull.draft, pull.user, pull.updated_at, pull.html_url, repository_url = "https://api.github.com/" + repo,
        pull_request = new { merged_at = merged ? updated_at : null } };
    result = new { items = match ? new[] { item } : Array.Empty<object>(), total_count = match ? 1 : 0 };
}
else if (method == "GET" && endpoint == repo + "/pulls/7") result = pull;
else if (method == "GET" && endpoint == repo + "/pulls/8")
    result = new { number=8, head = new { sha = onDemandSha }, @base = new { sha=primary }, commits=2 };
else if (method == "GET" && endpoint == repo + "/pulls/81")
    result = new { number=81, head = new { sha = onDemandSha }, @base = new { sha=onDemandSha }, commits=2 };
else if (method == "GET" && (endpoint == repo + "/pulls/8/commits?per_page=100&page=1" ||
    endpoint == repo + "/pulls/81/commits?per_page=100&page=1"))
    result = new[]{firstCommit,lastCommit};
else if (method == "GET" && endpoint == repo + "/commits/" + first)
    result = new { firstCommit.sha, firstCommit.author, firstCommit.parents, firstCommit.commit,
        files=new[]{ new { filename="Game.cs", status="modified", additions=1, deletions=1,
            patch="@@ -1 +1 @@\n-public class Game { }\n+public class Game { int Coins; int Points() => Coins; }" } } };
else if (method == "GET" && endpoint == repo + "/pulls/9") result = new {
    number = 9, locked = true, pull.title, pull.state, pull.user, pull.head, pull.@base, pull.updated_at };
else if (method == "GET" && endpoint == repo + "/pulls/9/files?per_page=100&page=1")
    result = new[] {
        new { filename="Old.cs",status="removed",additions=0,deletions=4,
            patch="@@ -1,4 +0,0 @@\n-class A\n-{\n-    int Add(int n) => n + 1;\n-}" },
        new { filename="New.cs",status="added",additions=4,deletions=0,
            patch="@@ -0,0 +1,4 @@\n+class B\n+{\n+    int Add(int n) => n + 2;\n+}" }
    };
else if (method == "GET" && endpoint.StartsWith(repo + "/pulls/9/")) result = Array.Empty<object>();
else if (method == "GET" && endpoint == repo + "/pulls?state=open&sort=updated&direction=desc&per_page=100")
    result = new[] { pull };
else if (method == "GET" && endpoint == repo + "/pulls/7/files?per_page=100&page=1")
{
    result = new[] { new { filename = "Game.cs", sha=new string('a',40), status = "modified", additions = 1, deletions = newBase?2:1,
        patch = newBase ? "@@ -1,2 +1 @@\n-public class Game\n-{}\n+public class Game { int Score; }" :
        "@@ -1 +1 @@\n-public class Game { }\n+public class Game { int Score; }" } };
    more = true;
}
else if (method == "GET" && endpoint == repo + "/pulls/7/files?per_page=100&page=2")
{
    for(int i=0;i<150 && File.Exists(update+".hold");i++) System.Threading.Thread.Sleep(25);
    result = new[] { new { filename = "Other.cs", status = "added", additions = 1, deletions = 0,
        patch = "@@ -0,0 +1 @@\n+\uFEFFpublic class Other { }" } };
}
else if (method == "GET" && endpoint == repo + "/contents/Other.cs?ref="+sha)
{
    byte[] bytes=System.Text.Encoding.UTF8.GetBytes(File.Exists(update+".mismatch")
        ? "public class Unexpected { }\n" : "\uFEFFpublic class Other { }\r\n");
    result=new { type="file",path="Other.cs",size=bytes.Length,encoding="base64",content=Convert.ToBase64String(bytes) };
}
else if (method == "GET" && endpoint == repo + "/pulls/7/comments?per_page=100&page=1")
{
    result = new object[] { comment, new { id=12L, in_reply_to_id=11L, user=new { login="reviewer", id=-5 },
        body="A reply", path="Game.cs", side="RIGHT", line=1, original_line=1 } };
    more=true;
}
else if (method == "GET" && endpoint == repo + "/pulls/7/comments?per_page=100&page=2")
    result = new object[] { new { id=13, user, path="Other.cs", side="LEFT", line=(int?)null,
        original_line=5, body="Earlier version" },new { id=14,user,subject_type="file",path="Game.cs",body="File note" }};
else return 5;
Console.WriteLine($"HTTP/2.0 {status}");
if (more) Console.WriteLine("Link: <https://api.github.com/" + repo + "/pulls/7/files?per_page=100&page=2>; rel=\"next\"");
Console.WriteLine();
Console.WriteLine(JsonSerializer.Serialize(result));
return 0;
`

async function withServer(options, task){
  const port=await testPort()
  const address='http://127.0.0.1:'+port
  const watch=options.includes('--watch-prs')
  const storage=watch?['--cache-dir',cache]:['--no-cache']
  const child=spawn('dotnet',[atlas,'--repo',repo,'--port',port,...storage,...options],
    {env:watch?{...env,GIT_TRACE:gitTrace}:env,windowsHide:true})
  const exited=once(child,'exit')
  let log=''
  for(const stream of [child.stdout,child.stderr])stream.on('data',chunk=>log+=chunk)
  async function request(route,params={},expected=200,options={}){
    const response=await fetch(address+'/api/'+route+'?'+new URLSearchParams(params),
      {signal:AbortSignal.timeout(10000),...options})
    const content=await response.text()
    const body=content?JSON.parse(content):null
    assert.equal(response.status,expected,route+' '+JSON.stringify(body))
    return body
  }
  try{
    for(let attempt=0;attempt<200;attempt++){
      if(child.exitCode!==null)throw Error(log)
      let state
      try{state=await request('status')}catch(error){
        if(error.cause?.code!=='ECONNREFUSED')throw error
      }
      if(state?.ready){
        const common={repo:repository,sha:state.sha}
        return await task({
          request:(route,params,expected,init)=>request(route,{...common,...params},expected,init),
          address,session:state.stats.serverId,readLog:()=>log
        })
      }
      await pause(50)
    }
    throw Error('Indexing timed out.\n'+log)
  }finally{
    if(child.exitCode===null && child.signalCode===null)child.kill()
    await exited
  }
}

const readCalls=()=>readFileSync(calls,'utf8').replaceAll('\r\n','\n')

async function checkReviewLimits(request,readLog,pull,address){
  // Block actual subprocesses on a gate instead of simulating slow responses
  // with a fixed sleep. A shared pool would leave history waiting for release.
  const gate=env.REVIEW_FIXTURE_UPDATE
  const started=number=>existsSync(gate+'.waiting.'+number)
  const requests=[901,902,903,904,905].map(number=>request('pull',{
    number,source:'github',knownDiff:'private-query-marker'
  },502))
  const results=Promise.allSettled(requests)
  try{
    const count=()=>[901,902,903,904,905].filter(started).length
    for(let i=0;i<200&&count()<4;i++)await pause(20)
    assert.equal(count(),4,'The GitHub pool must admit four independent requests')
    const [history,patch,preview]=await Promise.all([
      request('history'),
      request('commit/file',{id:primary,path:'Game.cs'}),
      request('pull/preview',{number:7,knownDiff:pull.diffKey})
    ])
    assert.equal(history[0].message,'Start')
    assert.match(patch.patch,/public class Game/)
    assert.deepEqual(preview.preview,pull)
    assert.equal(count(),4,'The fifth request must stay queued until a slot is released')
  }finally{
    writeFileSync(gate+'.release','')
    await results
  }
  for(const response of await results) {
    if(response.status==='rejected')throw response.reason
    assert.doesNotMatch(JSON.stringify(response.value),/private-upstream-body|private-query-marker/)
  }
  const warning='Review request failed with 502 (GitHub, ReviewException)'
  for(let i=0;i<100 && !readLog().includes(warning);i++)await pause(10)
  assert(readLog().includes(warning),'Record only the category and exception type for a 502')
  const zip=await report(address)
  const failures=zip.events.filter(event=>event.kind==='gitHubReviewFailed')
  assert.equal(failures.length,5,'Exactly one diagnostic event per failed request')
  assert(failures.every(event=>event.failure==='review'))
  assert.doesNotMatch(readLog()+JSON.stringify(zip),/private-upstream-body|private-query-marker/)
  console.log('PASS: slow GitHub calls leave history, local diff and cached preview available, with redacted 502 logs and ZIP')
}

async function checkPullCommits({request,address,session},source){
  const params={source,number:8,head:onDemandHead}
  const detail={...params,id:onDemandFirst}
  const stale={...detail,head:onDemandFirst}
  const open=(id,pullHead=onDemandHead,expected=200)=>request('revision',{source,number:8,id,pullHead},expected,{
    method:'POST',headers:{origin:address,'X-CodeAtlas-Session':session,'content-type':'application/json'},body:'{}'
  })
  const page=await request('pull/commits',{...params,page:1})
  assert.equal(page.more,false)
  assert.deepEqual(page.items.map(c=>c.sha),[onDemandFirst,onDemandHead])
  const history=(extra={},expected=200)=>request('pull/history',{...params,path:'Game.cs',...extra},expected,{
    method:'POST',headers:{origin:address,'X-CodeAtlas-Session':session,'content-type':'application/json'},body:'{}'
  })
  const versions=(await history()).items
  assert.deepEqual(versions.map(v=>v.sha),[onDemandHead,onDemandFirst])
  assert.deepEqual((await history({path:'Settings.json'})).items.map(v=>v.sha),[onDemandHead])
  const base=(await request('file-history',{branch:true,path:'Game.cs'})).items[0]
  assert.equal(base.sha,primary)
  const cross=await request('file-history/diff',{from:base.key,to:versions[0].key})
  assert.equal(cross.before,primary)
  assert.equal(cross.after,onDemandHead)
  assert.match(cross.file.patch,/\+public class Game .*int Bonus/)
  assert.doesNotMatch(cross.file.patch,/Coins/)
  const reverse=await request('file-history/diff',{from:versions[0].key,to:versions[1].key})
  assert.match(reverse.file.patch,/\+public class Game .*int Coins/)
  assert.match(reverse.file.patch,/-public class Game .*int Bonus/)
  await history({head:onDemandFirst},409)
  if(source==='github'){
    await history({accountId:'stale'},409)
    // After merge the target may already contain every PR commit.
    assert.deepEqual((await history({number:81})).items.map(v=>v.sha),[onDemandHead,onDemandFirst])
  }
  await request('pull/commits',{...params,page:0},400)
  await request('pull/commit',{...detail,id:onDemandFirst.slice(0,8)},400)
  if(source==='github')await request('pull/commits',{...params,page:4},400)
  else assert.deepEqual((await request('pull/commits',{...params,page:2})).items,[])
  const first=page.items.find(c=>c.sha===onDemandFirst)
  assert.equal(first.message,'Introduce coins')
  assert(first.author&&first.date)
  const commit=await request('pull/commit',detail)
  assert.equal(commit.sha,onDemandFirst)
  assert.equal(commit.parent,primary)
  const compared=await request('review/compare',{...detail,path:'Game.cs'})
  assert.equal(compared.afterSha,onDemandFirst)
  assert.equal(compared.beforeSha,primary)
  assert.equal(compared.oldLength,1)
  assert.match(compared.after[0],/int Coins/)
  assert.deepEqual(commit.files.map(f=>f.path),['Game.cs'])
  const file=source==='github'?commit.files[0]:await request('pull/commit/file',{...detail,path:'Game.cs'})
  if(source==='git'){
    assert.match(commit.files[0].contentId,/^:100644 100644 [\da-f]{40} [\da-f]{40} M$/)
    assert.equal(file.contentId,commit.files[0].contentId)
  }
  assert.match(file.patch,/\+public class Game .*int Coins/)
  assert.doesNotMatch(file.patch,/Bonus/)
  await request('pull/commits',{...stale,page:1},409)
  await request('pull/commit',stale,409)
  await open(onDemandFirst,onDemandFirst,409)
  // Neither the base commit nor another PR's SHA is part of PR #8.
  for(const id of [primary,head]){
    await request('pull/commit',{...detail,id},404)
    if(source==='git')await request('pull/commit/file',{...detail,id,path:'Game.cs'},404)
    await open(id,onDemandHead,404)
  }
  if(source==='github'){
    // A Blame association lookup is separate from reading commit details.
    for(const hash of [head,primary]){
      assert(!readCalls().split('\n').some(line=>line.split('?')[0]==='GET repos/Fixture/Game/commits/'+hash))
    }
  }
  assert.deepEqual(await open(onDemandFirst),{sha:onDemandFirst})
  let index
  for(let attempt=0;attempt<160;attempt++){
    index=await request('status',{revision:onDemandFirst})
    if(index.ready)break
    assert.equal(index.stats.error,null)
    await pause(50)
  }
  assert(index.ready)
  assert.equal(index.sha,onDemandFirst)
  const data=await request('file',{sha:onDemandFirst,path:'Game.cs'})
  assert.match(data.lines[0],/int Coins/)
  const use=data.tokens[0].find(t=>!t.declaration&&data.lines[0].slice(t.start,t.start+t.length)==='Coins')
  const symbol=await request('symbol/'+use.id,{sha:onDemandFirst})
  assert.equal(symbol.name,'Coins')
  assert.equal(symbol.usages.length,1)
  assert.equal(symbol.usages[0].column,use.start+1)
  assert.equal((await request('file',{path:'Game.cs'})).lines[0],'public class Game { }')
  console.log('PASS: '+source+' PR commit list, individual diff, membership, stale head and exact Open in Code navigation')
}

const commentBody='Fixture comment'
const post=(headers,body={})=>({
  method:'POST',headers:{'content-type':'application/json',...headers},
  body:JSON.stringify({head,path:'Game.cs',line:1,side:'RIGHT',body:commentBody,...body})
})
try{
  assert.match(avatar('Ada Lovelace'),/data-initials="AL"/)
  assert.match(avatar('DevTeam',583231),/src="\/api\/reviews\/avatar\/583231"/)
  assert.doesNotMatch(avatar('"><script>', 'https://example.invalid/'),/src=|script|example/i)
  prepareFixture()
  await withServer([],async ({request,address,session,readLog})=>{
    assert.match(session,/^[a-f0-9]{32}$/)
    assert.deepEqual((await request('reviews')).repositories,[repository])
    assert.equal((await request('status')).stats.githubRepository,repository)
    await request('reviews/avatar/583231',{},404) // Not yet seen in any GitHub review.
    await request('commit/pull',{id:head},404)
    await request('commit/pull',{id:'HEAD'},400)
    const associated=await request('commit/pull',{id:primary})
    assert.equal(associated.number,10)
    assert.equal(associated.repo,repository)
    assert.equal(associated.source,'github')
    const afterLookup=readCalls()
    assert.deepEqual(await request('commit/pull',{id:primary.slice(0,10)}),associated)
    assert.equal(readCalls(),afterLookup)
    for(const state of ['open','merged','closed','all']){
      const page=await request('pulls',{state,author:'octocat',q:'Update Game'})
      assert.equal(page.auth,'gh')
      assert.equal(page.source,'github')
      assert.equal(page.list.items[0].state,state==='all'?'open':state)
      assert.equal(page.list.items[0].draft,true)
      assert.equal(page.list.items[0].avatarId,583231)
      assert.doesNotMatch(JSON.stringify(page.list),/ignore-me/)
      assert.deepEqual(page.list.authors,['octocat'])
    }
    assert.deepEqual((await request('pulls',{author:'nobody'})).list.items,[])
    assert.deepEqual((await request('pulls',{author:'managed_org'})).list.items,[])
    assert.equal((await request('pulls',{q:'#7'})).list.items[0].number,7)
    assert.equal((await request('pulls',{q:'#7',state:'merged'})).list.items.length,0)
    assert.match(readCalls(),/is:open author:octocat in:title,body "Update Game"/)
    const mine={requested:true,state:'open',author:'octocat',q:'Update Game'}
    const requested=await request('pulls',mine)
    assert.equal(requested.source,'github')
    assert.equal(requested.list.items[0].number,7)
    await request('pulls',{...mine,page:2})
    assert.match(readCalls(),/is:open review-requested:@me author:octocat in:title,body "Update Game".*per_page=30&page=2/)
    assert.equal((await request('pulls',{...mine,author:'another'})).list.total,0)
    assert.equal((await request('pulls',{...mine,q:'#7'})).list.items[0].number,7)
    assert.equal((await request('pulls',{...mine,q:'#7',state:'merged'})).list.total,0)
    assert.equal((await request('pulls',{...mine,q:'#9'})).list.total,0)
    await request('pulls',{requested:true,q:'denied'},403)
    assert.equal((await request('pulls',{requested:false,q:'denied'})).source,'github')
    writeFileSync(env.REVIEW_FIXTURE_UPDATE+'.switch','')
    assert.match((await request('pulls',mine,409)).error,/user changed/)
    rmSync(env.REVIEW_FIXTURE_UPDATE+'.switch')
    const progressId='df35377e-eec5-46d6-84d8-3a8561462fc8'
    const progress=async()=> (await request('pull/progress',{progressId})).progress
    writeFileSync(env.REVIEW_FIXTURE_UPDATE+'.hold','')
    const pendingPull=request('pull',{number:7,source:'github',progressId})
    let partial
    try{
      for(let i=0;i<140;i++){
        partial=await progress()
        if(partial?.files===1 && partial.comments>0)break
        await pause(40)
      }
    }finally{rmSync(env.REVIEW_FIXTURE_UPDATE+'.hold')}
    const pull=await pendingPull
    assert.equal(partial.stage,'pages')
    assert.equal(partial.files,1)
    assert.equal(partial.totalFiles,2)
    assert.equal(partial.totalComments,4)
    assert(partial.comments>0)
    assert.equal(await progress(),null)
    assert.equal(requested.accountId,pull.accountId)
    assert.equal(pull.headSha,head)
    assert.equal(pull.pull.avatarId,583231)
    assert.equal(pull.reviewerAvatarId,583231)
    assert.equal(pull.comments[0].avatarId,583231)
    assert.equal(pull.comments[1].avatarId,null)
    await request('reviews/avatar/583231',{},204) // CDN access disabled by the fixture proxy.
    await request('reviews/avatar/-5',{},404)
    await request('reviews/avatar/other',{},404)
    assert.equal(pull.canComment,true)
    assert(!pull.readOnlyReason)
    const locked=await request('pull',{number:9,source:'github'})
    assert.equal(locked.canComment,false)
    const beforeMoves=readCalls()
    const moved=await request('review/compare',{source:'github',number:9,head,path:'Old.cs',accountId:locked.accountId})
    assert.equal(moved.moves.length,1)
    assert.equal(moved.moves[0].before.start,3)
    assert.equal(moved.moves[0].after.path,'New.cs')
    assert.deepEqual(moved.moves[0].after.lines,['    int Add(int n) => n + 2;'])
    assert.equal(readCalls(),beforeMoves,'Method moves use the verified PR patches without downloading other files')
    assert.match(locked.readOnlyReason,/locked/)
    assert(!locked.reviewer)
    assert.equal(pull.truncated,false)
    assert.deepEqual(pull.files.map(file=>file.path),['Game.cs','Other.cs'])
    assert.equal(pull.files[0].contentId,'a'.repeat(40))
    assert.equal(pull.comments[0].body,commentBody)
    assert.equal(pull.comments[1].author,'reviewer')
    assert.equal(pull.comments[1].inReplyToId,11)
    assert.equal(pull.comments[2].outdated,true)
    assert.equal(pull.comments[2].originalLine,5)
    assert.equal(pull.comments[3].fileLevel,true)
    assert.equal(pull.reviewer,'octocat')
    assert(pull.accountId)
    assert(pull.diffKey)
    const pages=()=>readCalls().split('\n').filter(l=>l.includes('pulls/7/files?')).length
    const oldPages=pages()
    const preview=knownDiff=>request('pull/preview',{number:7,knownDiff})
    const beforePreview=readCalls()
    assert.deepEqual((await preview(pull.diffKey)).preview,pull)
    assert.equal((await preview('other-account')).preview,null)
    assert.equal(readCalls(),beforePreview,'Returning to a cached review should not contact GitHub')
    await checkReviewLimits(request,readLog,pull,address)
    const compareParams={source:'github',number:7,head,path:'Game.cs',accountId:pull.accountId}
    const beforeCompare=readCalls()
    const compared=await request('review/compare',compareParams)
    assert.equal(compared.oldLength,1)
    assert.equal(compared.afterSha,head)
    assert.deepEqual(compared.after,['public class Game { int Score; }'])
    assert.equal(compared.analysis.parsed,true)
    await request('review/compare',{...compareParams,accountId:'other'},409)
    await request('review/compare',{...compareParams,path:'Settings.json'},404)
    assert.equal(readCalls(),beforeCompare,'Verified GitHub PR with a local head requires no more API calls')
    writeFileSync(env.REVIEW_FIXTURE_UPDATE+'.mismatch','')
    await request('review/compare',{...compareParams,path:'Other.cs'},422)
    rmSync(env.REVIEW_FIXTURE_UPDATE+'.mismatch')
    const fromGitHub=await request('review/compare',{...compareParams,path:'Other.cs'})
    assert.equal(fromGitHub.oldLength,0)
    assert.deepEqual(fromGitHub.after,['public class Other { }'])
    assert(readCalls().includes('GET repos/Fixture/Game/contents/Other.cs?ref='+head))
    const afterRead=readCalls()
    assert.deepEqual((await request('review/compare',{...compareParams,path:'Other.cs'})).after,fromGitHub.after)
    assert.equal(readCalls(),afterRead,'Repeat comparison must reuse the verified head file')
    const reopen=knownDiff=>request('pull',{number:7,source:'github',knownDiff})
    const cached=await reopen(pull.diffKey)
    assert.equal(cached.filesReused,true)
    assert.deepEqual(cached.files,[])
    assert.equal(pages(),oldPages)
    assert.deepEqual(cached.comments,pull.comments)
    for(const bad of [pull.accountId,'c'.repeat(40),head]){
      const changed=await reopen(pull.diffKey.replace(bad,'wrong'))
      assert.equal(changed.filesReused,false)
      assert.deepEqual(changed.files,pull.files)
    }
    assert.equal(pages(),oldPages+6)
    writeFileSync(env.REVIEW_FIXTURE_UPDATE+'.base','')
    const rebased=await reopen(pull.diffKey)
    assert.equal(rebased.filesReused,false)
    assert.equal((await preview(pull.diffKey)).preview,null)
    assert.deepEqual((await preview(rebased.diffKey)).preview,rebased)
    assert.equal((await request('review/compare',compareParams)).oldLength,2)
    rmSync(env.REVIEW_FIXTURE_UPDATE+'.base')
    await reopen(rebased.diffKey)
    assert.equal((await request('review/compare',compareParams)).oldLength,1)
    console.log('PASS: verified PR comparison, GitHub file fallback and base refresh at the same head')
    assert.equal((await request('pulls',{state:'open'})).accountId,pull.accountId)
    const publish=(status,headers,body)=>request('pull/comment',{number:7},status,post(headers,{accountId:pull.accountId,...body}))
    const headers={origin:address,'X-CodeAtlas-Session':session}
    const tools=await request('tools',{})
    assert.equal(tools.account,'octocat')
    assert.equal(tools.mode,'gh')
    assert.equal(tools.cacheLimitBytes,5_000_000_000)
    assert.equal(tools.cacheEnabled,false)
    assert.equal(tools.cacheUsedBytes,null)
    assert.equal(tools.gh,'gh version test')
    assert.deepEqual(tools.accounts.filter(a=>a.mode==='gh').map(a=>a.login),['octocat','reviewer','managed_org'])
    assert.deepEqual(tools.accounts.filter(a=>a.mode==='git').map(a=>a.login),['managed_org'])
    assert.equal(tools.accountHealth.access,'connected')
    assert.equal(tools.accountHealth.ghAccountCount,3)
    assert.equal(tools.accountHealth.ghStatus,'partial')
    assert.equal(tools.accountHealth.gitAccountCount,1)
    assert.equal(tools.accountHealth.ghUnverifiedCount,2)
    assert.doesNotMatch(JSON.stringify(tools.accountHealth),/octocat|managed_org|reviewer|invalid|expired/)
    await request('tools/account',{},403,post({origin:address},{mode:'gh',login:'reviewer'}))
    await request('tools/account',{},400,post(headers,{mode:'gh',login:'unknown'}))
    await request('tools/account',{},401,post(headers,{mode:'gh',login:'reviewer'}))
    await request('tools/account',{},401,post(headers,{mode:'gh',login:'managed_org'}))
    const beforeGuard=readCalls()
    assert.match((await publish(409,headers,{accountId:'previous'})).error,/account changed/)
    await publish(403,{...headers,origin:'https://untrusted.example'})
    await publish(403,{origin:address})
    assert.equal(readCalls(),beforeGuard)
    assert.match((await publish(409,headers,{head:'b'.repeat(40)})).error,/head changed/)
    await publish(422,headers,{line:999})
    assert.doesNotMatch(readCalls(),/^POST /m)
    assert.equal((await publish(200,headers)).body,commentBody)
    assert.deepEqual(readCalls().trimEnd().split('\n').slice(-5),[
      'GET repos/Fixture/Game/pulls/7',
      'GET repos/Fixture/Game/pulls/7/files?per_page=100&page=1',
      'GET user',
      'GET repos/Fixture/Game/pulls/7',
      'POST repos/Fixture/Game/pulls/7/comments'
    ])
    const reply=(status,fields={},h=headers)=>request('pull/reply',{number:7},status,
      post(h,{accountId:pull.accountId,commentId:11,body:' Fixture reply ',...fields}))
    await reply(403,{}, {...headers,origin:'https://untrusted.example'})
    await reply(409,{accountId:'previous'})
    await reply(400,{body:'  '})
    await reply(409,{head:'b'.repeat(40)})
    await reply(409,{commentId:12})
    await reply(409,{commentId:13})
    assert.doesNotMatch(readCalls(),/^POST .*replies/m)
    const result=await reply(200)
    assert.equal(result.body,'Fixture reply')
    assert.equal(result.inReplyToId,11)
    assert.equal(result.avatarId,583231)
    assert.deepEqual(readCalls().trimEnd().split('\n').slice(-4),[
      'GET repos/Fixture/Game/pulls/comments/11','GET user',
      'GET repos/Fixture/Game/pulls/7','POST repos/Fixture/Game/pulls/7/comments/11/replies'
    ])
    const decide=(status,fields={},h=headers)=>request('pull/review',{number:7},status,
      post(h,{accountId:pull.accountId,reviewer:'octocat',event:'APPROVE',...fields}))
    await decide(403)
    writeFileSync(env.REVIEW_FIXTURE_UPDATE+'.other','')
    await decide(403,{}, {...headers,origin:'https://untrusted.example'})
    await decide(409,{accountId:'previous'})
    await decide(409,{reviewer:'different'})
    await decide(409,{head:'b'.repeat(40)})
    await decide(400,{event:'REQUEST_CHANGES',body:' '})
    await decide(400,{event:'MERGE'})
    assert.doesNotMatch(readCalls(),/^POST .*\/reviews$/m)
    assert.equal((await decide(200,{body:''})).state,'APPROVED')
    assert.equal((await decide(200,{event:'REQUEST_CHANGES',body:' Please fix '})).state,'CHANGES_REQUESTED')
    rmSync(env.REVIEW_FIXTURE_UPDATE+'.other')
  })
  // Explicit account discovery is independent of any environment-based default.
  // An invalid test value prevents an HTTP request from the default provider.
  env.GH_TOKEN='invalid fixture'
  env.GITHUB_TOKEN='invalid fixture'
  await withServer([],async ({request})=>{
    const tools=await request('tools')
    assert.equal(tools.mode,'token')
    assert.equal(tools.accountHealth.environmentOverride,true)
    assert.equal(tools.accountHealth.ghAccountCount,3)
    assert.equal(tools.accountHealth.access,'unauthorized')
    await request('pulls',{requested:true},401)
  })
  delete env.GH_TOKEN
  delete env.GITHUB_TOKEN
  env.REVIEW_FIXTURE_ANONYMOUS='1'
  await withServer([],async ({request})=>{
    assert.match((await request('pulls',{requested:true},401)).error,/Sign in to GitHub/)
  })
  delete env.REVIEW_FIXTURE_ANONYMOUS
  const beforeOffline=readCalls()
  await withServer(['--offline'],async ({request,address,session})=>{
    const config=await request('reviews')
    assert.equal(config.offline,true)
    assert.equal((await request('commit/pull',{id:primary})).number,null)
    assert.equal((await request('tools',{})).mode,'offline')
    assert.deepEqual(config.repositories,[])
    await request('reviews/avatar/583231',{},404)
    await request('pulls',{},404)
    await request('pulls',{requested:true},400)
    await request('pull',{number:7,source:'github'},404)
    await request('pull/commits',{number:8,source:'github',head:onDemandHead,page:1},404)
    await request('pull/commit',{number:8,source:'github',head:onDemandHead,id:onDemandFirst},404)
    await request('pull/comment',{number:7},404,post({origin:address,'X-CodeAtlas-Session':session}))
  })
  assert.equal(readCalls(),beforeOffline)
  await withServer(['--watch-prs','30'],async ({request,address,session})=>{
    let status
    for(let attempt=0;attempt<160;attempt++){
      status=await request('status')
      assert.equal(status.sha,primary)
      assert.equal(status.ready,true)
      assert.equal(status.stats.monitor.interval,30)
      assert.equal(status.stats.monitor.error,null)
      if(status.stats.monitor.ready && !status.stats.monitor.building)break
      await pause(50)
    }
    assert.equal(status.stats.monitor.ready,true,'The monitor should index the advertised local PR head.')
    assert.equal(status.stats.monitor.building,false)
    assert.equal(status.stats.monitor.source,'github')
    assert.equal(status.stats.monitor.open,1)
    assert.equal(status.stats.monitor.target,head)
    assert.match(readCalls(),/GET repos\/Fixture\/Game\/pulls\?state=open&sort=updated&direction=desc&per_page=100/)
    const watched=await request('status',{revision:head})
    assert.equal(watched.stats.githubRepository,repository)
    assert.equal(watched.ready,true)
    assert.equal(watched.sha,head)
    assert.equal(watched.stats.review,true)
    const usage=await request('tools')
    assert.equal(usage.cacheEnabled,true)
    assert.equal(usage.cacheEntries,1)
    assert.equal(usage.cacheUsedBytes,watched.stats.cache.bytes)
    assert.match((await request('file',{sha:head,path:'Game.cs'})).lines[0],/int Score/)

    const revision=(id,expected)=>request('revision',{id,number:8,source:'github'},expected,{
      method:'POST',headers:{origin:address,'X-CodeAtlas-Session':session,'content-type':'application/json'},
      body:'{}'
    })
    assert.match((await revision(head,409)).error,/PR changed/)
    assert.equal((await request('status')).stats.monitor.target,head)
    assert.deepEqual(await revision(onDemandHead,200),{sha:onDemandHead})
    let opened
    for(let attempt=0;attempt<160;attempt++){
      opened=await request('status',{revision:onDemandHead})
      if(opened.ready)break
      assert.equal(opened.stats.error,null)
      await pause(50)
    }
    assert.equal(opened.ready,true,'The on-demand PR revision should finish indexing.')
    assert.equal(opened.sha,onDemandHead)
    const prFile=await request('file',{sha:onDemandHead,path:'Game.cs'})
    assert.match(prFile.lines[0],/int Bonus/)
    const bonus=prFile.tokens[0].find(t=>!t.declaration&&prFile.lines[0].slice(t.start,t.start+t.length)==='Bonus')
    const symbol=await request('symbol/'+bonus.id,{sha:onDemandHead})
    assert.equal(symbol.name,'Bonus')
    assert.equal(symbol.usages.length,1)
    assert.equal(symbol.usages[0].column,bonus.start+1)
    assert.equal(symbol.declaration.column,prFile.lines[0].indexOf('Bonus')+1)
    assert.deepEqual((await request('file',{sha:onDemandHead,path:'Settings.json'})).lines,['{"version":"PR"}'])
    assert.deepEqual((await request('file',{path:'Settings.json'})).lines,['{"version":"develop"}'])
    assert.equal((await request('status')).sha,primary)
    assert.equal((await request('file',{path:'Game.cs'})).lines[0],'public class Game { }')
    assert.equal(readCalls().split('\n').filter(line=>line==='GET repos/Fixture/Game/pulls/8').length,2)
    if(follow){
      const firstCheck=status.stats.monitor.checked
      writeFileSync(env.REVIEW_FIXTURE_UPDATE,updatedHead)
      const deadline=Date.now()+115000
      let protectedActiveReview=false
      while(Date.now()<deadline){
        await pause(1000)
        const branch=await request('status')
        assert.equal(branch.sha,primary)
        const m=branch.stats.monitor
        assert.equal(m.error,null)
        if(m.checked!==firstCheck&&m.target===onDemandHead)protectedActiveReview=true
        if(m.ready&&!m.building&&m.target===updatedHead)break
      }
      assert(protectedActiveReview,'An actively viewed review must survive the next monitor tick')
      const updated=await request('status',{revision:updatedHead})
      assert.equal(updated.ready,true)
      assert.match((await request('file',{sha:updatedHead,path:'Game.cs'})).lines[0],/int HighScore/)
      assert.equal((await request('status',{revision:onDemandHead})).ready,true)
      assert.equal((await request('file',{path:'Game.cs'})).lines[0],'public class Game { }')
      console.log('PASS: changed PR head warmed after an active review expired, primary stayed available')
    }
  })
  assert.equal(existsSync(join(cache,'review-objects')),false,'Local PR heads should not use the fetch object cache.')
  assert.doesNotMatch(readFileSync(gitTrace,'utf8'),/\bgit (?:fetch|ls-remote)\b/)
  await withServer([],ctx=>checkPullCommits(ctx,'github'))
  await withServer([],async ctx=>{
    // The server knows the repository slug. Only allow ls-remote against
    // this fixture, whose pull ref points at a commit outside develop.
    execFileSync('git',['remote','set-url','origin',repo],{cwd:repo,env})
    await checkPullCommits(ctx,'git')
  })
  console.log('PASS: pull filters, diffs, comment guards and simulated POST, offline mode, PR monitor and exact on-demand revisions')
}finally{
  rmSync(temp,{recursive:true,force:true,maxRetries:3})
}
