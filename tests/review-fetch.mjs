// Run after dotnet build -c Release. All remotes and identities are local fixtures.
import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {once} from 'node:events'
import {copyFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {delimiter,join,resolve} from 'node:path'
import {setTimeout as pause} from 'node:timers/promises'
import {inflateRawSync} from 'node:zlib'

const atlas=resolve(process.argv[2]??'bin/Release/net10.0/CodeAtlas.dll')
const temp=realpathSync(mkdtempSync(join(tmpdir(),'CodeAtlas PR fetch ')))
const repo=join(temp,'checkout'),author=join(temp,'author'),cache=join(temp,'cache'),bin=join(temp,'bin')
const remote='git@github.com:Fixture/Game.git'
const file='PrivateGame.cs',draft='// unsaved working copy\n'
const actual=execFileSync(process.platform==='win32'?'where.exe':'which',['git'],{encoding:'utf8'}).trim().split(/\r?\n/)[0]
const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^(GIT_|GH_|GITHUB_|HTTP_PROXY$|HTTPS_PROXY$|ALL_PROXY$|NO_PROXY$)/i.test(k)))
Object.assign(env,{
  GIT_CONFIG_GLOBAL:join(temp,'gitconfig'),GIT_CONFIG_NOSYSTEM:'1',GIT_ALLOW_PROTOCOL:'file',
  GIT_AUTHOR_NAME:'Fixture',GIT_AUTHOR_EMAIL:'test@example.invalid',
  GIT_COMMITTER_NAME:'Fixture',GIT_COMMITTER_EMAIL:'test@example.invalid',
  HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1',NO_PROXY:'127.0.0.1',
  GH_CONFIG_DIR:join(temp,'gh-config'),FIXTURE_GIT:actual,FIXTURE_REMOTE:author,
  FIXTURE_DENY:join(temp,'deny'),FIXTURE_CALLS:join(temp,'calls')
})
const git=(cwd,...args)=>execFileSync(actual,args,{cwd,env,stdio:'pipe',encoding:'utf8'}).trim()
const read=path=>readFileSync(path,'utf8')
const calls=()=>read(env.FIXTURE_CALLS).trim().split(/\r?\n/)

// A single .NET apphost doubles as gh and git. The shim validates the outgoing
// arguments first, then substitutes a local repo before invoking real Git.
const shim=String.raw`
using System.Diagnostics;
using System.Text.Json;
string Env(string key)=>Environment.GetEnvironmentVariable("FIXTURE_"+key)!;
if(Path.GetFileNameWithoutExtension(Environment.ProcessPath)=="gh"){
    if(args is ["auth","status",..])return 0;
    if(args is ["api","repos/Fixture/Game/pulls/7",..]){
        Console.WriteLine("HTTP/2.0 200\n");
        Console.WriteLine(JsonSerializer.Serialize(new {head=new {sha=Env("HEAD")},@base=new {sha=Env("BASE")},commits=2}));
        return 0;
    }
    if(args is ["api","repos/Fixture/Game/pulls/7/commits?per_page=100&page=1",..]){
        Console.WriteLine("HTTP/2.0 200\n");
        Console.WriteLine(JsonSerializer.Serialize(new[]{new {sha=Env("EARLY")},new {sha=Env("HEAD")}}));
        return 0;
    }
    return 2;
}
const string url="https://github.com/Fixture/Game.git";
if(args.Contains("fetch")){
    int reset=Array.IndexOf(args,"credential.helper=");
    int helper=Array.IndexOf(args,"credential.helper=!gh auth git-credential");
    int address=Array.IndexOf(args,url);
    bool valid=reset>=0 && helper>reset && address>helper &&
        args.Last()=="+refs/pull/7/head:refs/codeatlas/pull/7" &&
        args.Contains("--no-write-fetch-head") && args.Contains("--no-recurse-submodules");
    File.AppendAllText(Env("CALLS"),valid?"gh-fetch\n":"unexpected-fetch\n");
    if(!valid)return 42;
    if(File.Exists(Env("DENY"))){
        Console.Error.WriteLine("remote: Repository not found.");
        Console.Error.WriteLine("fatal: private-fixture-error in "+Env("REMOTE"));
        return 128;
    }
    args[address]=Env("REMOTE");
}
if(args.Contains("ls-remote") && !args.Contains("--get-url"))return 43;
var start=new ProcessStartInfo(Env("GIT")){UseShellExecute=false};
start.Environment["GIT_ALLOW_PROTOCOL"]="file";
foreach(var arg in args)start.ArgumentList.Add(arg);
using var child=Process.Start(start)!;
child.WaitForExit();
return child.ExitCode;
`

function fixture(){
  mkdirSync(author)
  git(author,'init','-q','-b','develop')
  function commit(source){
    writeFileSync(join(author,file),source+'\n')
    git(author,'add',file)
    git(author,'commit','--no-gpg-sign','-qm','fixture')
    return git(author,'rev-parse','HEAD')
  }
  const primary=commit('public class Before {}')
  git(temp,'clone','-q','--no-local',author,repo)
  git(repo,'remote','set-url','origin',remote)
  writeFileSync(join(repo,file),draft)
  const early=commit('public class Intermediate {}')
  writeFileSync(join(author,'Review.asmdef'),'{"name":"Review"}')
  git(author,'add','Review.asmdef')
  const head=commit('public class After {}')
  git(author,'update-ref','refs/pull/7/head',head)
  env.FIXTURE_HEAD=head
  env.FIXTURE_EARLY=early
  env.FIXTURE_BASE=primary
  writeFileSync(env.FIXTURE_CALLS,'')
  writeFileSync(env.FIXTURE_DENY,'1')
  writeFileSync(join(temp,'NuGet.Config'),'<configuration><packageSources><clear /></packageSources></configuration>')
  writeFileSync(join(temp,'git.csproj'),'<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><OutputType>Exe</OutputType><ImplicitUsings>enable</ImplicitUsings></PropertyGroup></Project>')
  writeFileSync(join(temp,'Program.cs'),shim)
  execFileSync('dotnet',['build','git.csproj','-o',bin,'--configfile','NuGet.Config','--verbosity','quiet'],{cwd:temp,env,stdio:'pipe'})
  const ext=process.platform==='win32'?'.exe':''
  copyFileSync(join(bin,'git'+ext),join(bin,'gh'+ext))
  const path=Object.keys(env).find(k=>k.toLowerCase()==='path')
  env[path]=bin+delimiter+env[path]
  return {primary,early,head}
}

async function report(address){
  const response=await fetch(address+'/api/diagnostics.zip')
  assert.equal(response.status,200)
  const zip=Buffer.from(await response.arrayBuffer())
  const entry=zip.readUInt32LE(zip.length-6)
  assert.equal(zip.subarray(entry+46,entry+46+zip.readUInt16LE(entry+28)).toString(),'diagnostics.json')
  const header=zip.readUInt32LE(entry+42)
  const data=header+30+zip.readUInt16LE(header+26)+zip.readUInt16LE(header+28)
  const bytes=zip.subarray(data,data+zip.readUInt32LE(entry+20))
  return JSON.parse((zip.readUInt16LE(entry+10)===8?inflateRawSync(bytes):bytes).toString())
}

async function run({primary,early,head},first){
  const cmd=atlas.endsWith('.dll')?['dotnet',atlas]:[atlas]
  const proc=spawn(cmd[0],[...cmd.slice(1),'--desktop','--repo',repo,'--ref','develop','--cache-dir',cache],{env,windowsHide:true})
  const exit=once(proc,'close')
  let out=''
  proc.stdout.on('data',v=>out+=v)
  proc.stderr.resume()
  async function wait(action){
    for(let i=0;i<300;i++){
      if(proc.exitCode!=null)throw Error('Server exited before completion')
      const value=await action()
      if(value)return value
      await pause(50)
    }
    throw Error('Server timed out')
  }
  try{
    const address=await wait(()=>/^CODEATLAS_READY (http:\/\/127\.0\.0\.1:\d+)\r?$/m.exec(out)?.[1])
    async function get(path,params={},init={}){
      const response=await fetch(address+'/api/'+path+'?'+new URLSearchParams(params),{...init,signal:AbortSignal.timeout(15000)})
      const body=await response.text()
      return {status:response.status,data:body?JSON.parse(body):null}
    }
    const ready=revision=>wait(async()=>{
      const {data}=await get('status',revision?{revision}:{})
      assert(!data.stats.error,data.stats.error)
      return data.ready&&data
    })
    const branch=await ready()
    assert.equal(branch.sha,primary)
    const open=(params={})=>get('revision',{sha:primary,id:head,repo:'Fixture/Game',number:7,source:'github',...params},{
      method:'POST',headers:{origin:address,'content-type':'application/json','X-CodeAtlas-Session':branch.stats.serverId},body:'{}'
    })
    if(first){
      const denied=await open()
      assert.deepEqual(calls(),['gh-fetch'])
      assert.equal(denied.status,404,denied.data.error)
      assert.match(denied.data.error,/could not find the repository|repository not found/i)
      const zip=await report(address)
      const detail=zip.background.pr.objects
      assert.equal(detail.stage,'fetch')
      assert.equal(detail.auth,'gh')
      assert.equal(detail.failure,'notFound')
      const output=JSON.stringify([denied.data,zip])
      for(const privateValue of ['private-fixture-error','Fixture/Game',file,head,primary,'CodeAtlas PR fetch'])assert(!output.includes(privateValue))
      rmSync(env.FIXTURE_DENY)
    }
    // First open is an earlier commit outside the local clone. Fetch the PR
    // ref once, validate its head, then index only the selected commit.
    assert.deepEqual(await open({id:early,pullHead:head}),{status:200,data:{sha:early}})
    const selected=await ready(early)
    assert.equal(selected.sha,early)
    assert.equal(selected.stats.timings.fetchedObjects,first)
    assert.equal(selected.stats.monitor.items.find(x=>x.sha===early).number,null)
    assert.match((await get('file',{sha:early,path:file})).data.lines[0],/class Intermediate/)
    assert.deepEqual(await open(),{status:200,data:{sha:head}})
    const pr=await ready(head)
    assert.equal(pr.sha,head)
    assert.equal(pr.stats.review,true)
    assert.equal(pr.stats.timings.fetchedObjects,false)
    if(!first)assert.equal(pr.stats.cache.state,'hit')
    assert.deepEqual((await get('documents',{sha:head})).data,['Review.asmdef'])
    assert.deepEqual((await get('documents',{sha:primary})).data,[])
    assert.equal((await get('search',{sha:head,scope:'files',q:'review.asmdef'})).data[0].file,'Review.asmdef')
    assert.deepEqual((await get('file',{sha:head,path:'Review.asmdef'})).data.lines,['{"name":"Review"}'])
    assert.equal((await get('file',{sha:primary,path:'Review.asmdef'})).status,404)
    assert.match((await get('file',{sha:head,path:file})).data.lines[0],/class After/)
    assert.match((await get('file',{sha:primary,path:file})).data.lines[0],/class Before/)
    assert.deepEqual(calls(),['gh-fetch','gh-fetch'])
  }finally{
    proc.stdin.end()
    const timer=setTimeout(()=>proc.kill(),5000)
    const [code]=await exit
    clearTimeout(timer)
    assert.equal(code,0)
  }
}

try{
  const refs=fixture()
  const before=git(repo,'show-ref')
  await run(refs,true)
  await run(refs,false)
  const root=join(cache,'review-objects')
  const dirs=readdirSync(root)
  assert.equal(dirs.length,1)
  assert.equal(git(join(root,dirs[0]),'rev-parse','refs/codeatlas/pull/7'),refs.head)
  assert.throws(()=>git(repo,'cat-file','-e',refs.head))
  assert.throws(()=>git(repo,'cat-file','-e',refs.early))
  assert.equal(git(repo,'show-ref'),before)
  assert.equal(git(repo,'remote','get-url','origin'),remote)
  assert.equal(read(join(repo,file)),draft)
  assert(!existsSync(join(repo,'.git','FETCH_HEAD')))
  console.log('PASS: gh-authenticated PR fetch, redacted failure ZIP, retry, isolated checkout, cached restart')
}finally{
  rmSync(temp,{recursive:true,force:true,maxRetries:4})
}
