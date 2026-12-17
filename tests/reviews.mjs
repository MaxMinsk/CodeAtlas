// Run dotnet build -c Release, then node tests/reviews.mjs [path/to/CodeAtlas.dll].
import assert from 'node:assert/strict'
import {execFileSync, spawn} from 'node:child_process'
import {once} from 'node:events'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {createServer} from 'node:net'
import {tmpdir} from 'node:os'
import {delimiter, join} from 'node:path'
import {setTimeout as pause} from 'node:timers/promises'

const temp=mkdtempSync(join(tmpdir(),'CodeAtlas reviews '))
const repo=join(temp,'repo')
const bin=join(temp,'bin')
const calls=join(temp,'calls.log')
const repository='Fixture/Game'
const head='a'.repeat(40)
const atlas=process.argv[2]??'bin/Release/net10.0/CodeAtlas.dll'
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
  git('init','-b','develop')
  git('remote','add','origin','https://github.com/'+repository+'.git')
  writeFileSync(join(repo,'Game.cs'),'public class Game { }\n')
  git('add','Game.cs')
  git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--no-gpg-sign','-qm','Start')
  writeFileSync(join(temp,'NuGet.Config'),'<configuration><packageSources><clear /></packageSources></configuration>')
  writeFileSync(join(temp,'gh.csproj'),'<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><OutputType>Exe</OutputType><ImplicitUsings>enable</ImplicitUsings></PropertyGroup></Project>')
  writeFileSync(join(temp,'Program.cs'),fakeGh)
  execFileSync('dotnet',['build','gh.csproj','-o',bin,'--configfile','NuGet.Config','--verbosity','quiet'],
    {cwd:temp,env,stdio:'pipe'})
  assert(existsSync(join(bin,process.platform==='win32'?'gh.exe':'gh')),'The fake gh executable is required.')
}

const fakeGh=String.raw`
using System.Text.Json;

void Log(string row) => File.AppendAllText(Environment.GetEnvironmentVariable("REVIEW_FIXTURE_LOG")!, row + "\n");
if (args.SequenceEqual(new[] {"auth", "status", "--hostname", "github.com"}))
{
    Log("auth");
    return 0;
}
if (args.Length < 7 || args[0] != "api" || args[2] != "--hostname" || args[3] != "github.com") return 2;

const string repo = "repos/Fixture/Game";
const string url = "https://github.com/Fixture/Game/pull/7";
string sha = new string('a', 40);
string endpoint = Uri.UnescapeDataString(args[1]);
string method = args[6];
if (!endpoint.Contains("/comments?")) Log(method + " " + endpoint);
var user = new { login = "octocat" };
var updated_at = "2026-12-16T12:00:00Z";
var pull = new { number = 7, title = "Update Game", state = "open", draft = true, user, updated_at, html_url = url,
    body = "Review Game", changed_files = 2, head = new { sha, @ref = "feature" }, @base = new { @ref = "develop" } };
var comment = new { id = 11, user, body = "Fixture comment", path = "Game.cs", line = 1, side = "RIGHT",
    created_at = updated_at, html_url = url + "#discussion-diff-11" };

object result;
bool more = false;
int status = 200;
if (method == "POST" && endpoint == repo + "/pulls/7/comments" && args.Contains("--input"))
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
    object item = new { pull.number, pull.title, state = closed || merged ? "closed" : "open",
        pull.draft, pull.user, pull.updated_at, pull.html_url, repository_url = "https://api.github.com/" + repo,
        pull_request = new { merged_at = merged ? updated_at : null } };
    result = new { items = match ? new[] { item } : Array.Empty<object>(), total_count = match ? 1 : 0 };
}
else if (method == "GET" && endpoint == repo + "/pulls/7") result = pull;
else if (method == "GET" && endpoint == repo + "/pulls/7/files?per_page=100&page=1")
{
    result = new[] { new { filename = "Game.cs", status = "modified", additions = 1, deletions = 1,
        patch = "@@ -1 +1 @@\n-public class Game { }\n+public class Game { int Score; }" } };
    more = true;
}
else if (method == "GET" && endpoint == repo + "/pulls/7/files?per_page=100&page=2")
{
    result = new[] { new { filename = "Other.cs", status = "added", additions = 1, deletions = 0,
        patch = "@@ -0,0 +1 @@\n+public class Other { }" } };
}
else if (method == "GET" && endpoint == repo + "/pulls/7/comments?per_page=100&page=1") result = new[] { comment };
else return 5;
Console.WriteLine($"HTTP/2.0 {status}");
if (more) Console.WriteLine("Link: <https://api.github.com/" + repo + "/pulls/7/files?per_page=100&page=2>; rel=\"next\"");
Console.WriteLine();
Console.WriteLine(JsonSerializer.Serialize(result));
return 0;
`

async function withServer(options, task){
  const probe=createServer().listen(0,'127.0.0.1')
  await once(probe,'listening')
  const {port}=probe.address()
  await new Promise(resolve=>probe.close(resolve))
  const address='http://127.0.0.1:'+port
  const child=spawn('dotnet',[atlas,'--repo',repo,'--port',port,'--no-cache',...options],
    {env,windowsHide:true})
  const exited=once(child,'exit')
  let log=''
  for(const stream of [child.stdout,child.stderr])stream.on('data',chunk=>log+=chunk)
  async function request(route,params={},expected=200,options={}){
    const response=await fetch(address+'/api/'+route+'?'+new URLSearchParams(params),
      {signal:AbortSignal.timeout(10000),...options})
    const body=await response.json()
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
          address,session:state.stats.serverId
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
const payload={head,path:'Game.cs',line:1,side:'RIGHT',body:'Fixture comment'}
const post=(headers,body={})=>({
  method:'POST',headers:{'content-type':'application/json',...headers},
  body:JSON.stringify({...payload,...body})
})
try{
  prepareFixture()
  await withServer([],async ({request,address,session})=>{
    assert.match(session,/^[a-f0-9]{32}$/)
    assert.deepEqual((await request('reviews')).repositories,[repository])
    for(const state of ['open','merged','closed','all']){
      const page=await request('pulls',{state,author:'octocat',q:'Update Game'})
      assert.equal(page.auth,'gh')
      assert.equal(page.source,'github')
      assert.equal(page.list.items[0].state,state==='all'?'open':state)
      assert.equal(page.list.items[0].draft,true)
      assert.deepEqual(page.list.authors,['octocat'])
    }
    assert.deepEqual((await request('pulls',{author:'nobody'})).list.items,[])
    assert.match(readCalls(),/is:open author:octocat in:title,body "Update Game"/)
    const pull=await request('pull',{number:7,source:'github'})
    assert.equal(pull.headSha,head)
    assert.equal(pull.canComment,true)
    assert.equal(pull.truncated,false)
    assert.deepEqual(pull.files.map(file=>file.path),['Game.cs','Other.cs'])
    assert.equal(pull.comments[0].body,payload.body)
    const publish=(status,headers,body)=>request('pull/comment',{number:7},status,post(headers,body))
    const headers={origin:address,'X-CodeAtlas-Session':session}
    const beforeGuard=readCalls()
    await publish(403,{...headers,origin:'https://untrusted.example'})
    await publish(403,{origin:address})
    assert.equal(readCalls(),beforeGuard)
    assert.match((await publish(409,headers,{head:'b'.repeat(40)})).error,/head changed/)
    await publish(422,headers,{line:999})
    assert.doesNotMatch(readCalls(),/^POST /m)
    assert.equal((await publish(200,headers)).body,payload.body)
    assert.deepEqual(readCalls().trimEnd().split('\n').slice(-4),[
      'GET repos/Fixture/Game/pulls/7',
      'GET repos/Fixture/Game/pulls/7/files?per_page=100&page=1',
      'GET repos/Fixture/Game/pulls/7',
      'POST repos/Fixture/Game/pulls/7/comments'
    ])
  })
  const beforeOffline=readCalls()
  await withServer(['--offline'],async ({request,address,session})=>{
    const config=await request('reviews')
    assert.equal(config.offline,true)
    assert.deepEqual(config.repositories,[])
    await request('pulls',{},404)
    await request('pull',{number:7,source:'github'},404)
    await request('pull/comment',{number:7},404,post({origin:address,'X-CodeAtlas-Session':session}))
  })
  assert.equal(readCalls(),beforeOffline)
  console.log('PASS: pull filters, paginated diffs, comments, origin and session checks, stale head, invalid line, simulated POST and offline mode')
}finally{
  rmSync(temp,{recursive:true,force:true,maxRetries:3})
}
