// Run dotnet build -c Release, then node tests/desktop.mjs [DLL or published executable].
import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {createHash} from 'node:crypto'
import {mkdirSync,mkdtempSync,realpathSync,readdirSync,readFileSync,rmSync,writeFileSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {delimiter,dirname,join,resolve} from 'node:path'
import {setTimeout as pause} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'

const atlas=process.argv[2]?resolve(process.argv[2]):fileURLToPath(new URL('../bin/Release/net10.0/CodeAtlas.dll',import.meta.url))
const command=atlas.endsWith('.dll')?'dotnet':atlas
const entry=atlas.endsWith('.dll')?[atlas]:[]
// Git returns physical paths on macOS, where /var is a symlink to /private/var.
// Use that same root for the repository, nested Unity folder and port checks.
const workspace=realpathSync.native(mkdtempSync(join(tmpdir(),'CodeAtlas desktop ')))
const repo=join(workspace,'repo')
const cwd=join(workspace,'unrelated')
const project=join(repo,'Unity Project')
const env={...Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_|^ATLAS_START_DIR$/i.test(key))),
  GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(workspace,'gitconfig'),GIT_ALLOW_PROTOCOL:'file',
  GIT_AUTHOR_NAME:'Fixture',GIT_AUTHOR_EMAIL:'fixture@example.invalid',
  GIT_COMMITTER_NAME:'Fixture',GIT_COMMITTER_EMAIL:'fixture@example.invalid'}
const running=new Set()

function gitAt(dir,args,input){return execFileSync('git',args,{cwd:dir,env,input,encoding:'utf8',stdio:'pipe'}).trim()}
const git=(...args)=>gitAt(repo,args)
function write(path,text){mkdirSync(dirname(path),{recursive:true});writeFileSync(path,text)}
async function until(action,message){
  for(let i=0;i<200;i++){
    const result=await action()
    if(result)return result
    await pause(50)
  }
  throw Error(message)
}
function inspect(folder){
  const row=execFileSync(command,[...entry,'--inspect-repo',folder],{cwd,env,encoding:'utf8',timeout:15000}).trimEnd()
  assert(!row.includes('\n') && !row.includes('placeholder-password'),'Inspection must output one safe JSON line')
  return JSON.parse(row)
}
function desktop(args,extra={}){
  const cache=args.includes('--cache-dir')?[]:['--no-cache']
  const child=spawn(command,[...entry,'--desktop','--repo',repo,...cache,...args],{cwd,env:{...env,...extra},windowsHide:true})
  const closed=new Promise(done=>child.once('close',(code,signal)=>done({code,signal})))
  let stdout='',stderr='',failure
  child.on('error',error=>{failure=error})
  child.stdout.on('data',chunk=>stdout+=chunk)
  child.stderr.on('data',chunk=>stderr+=chunk)
  const session={
    child,closed,
    get log(){return stdout+'\n'+stderr},
    async address(){
      return until(()=>{
        if(failure)throw failure
        if(child.exitCode!==null)throw Error('Desktop sidecar exited early\n'+session.log)
        return /^CODEATLAS_READY (http:\/\/127\.0\.0\.1:\d+)\r?$/m.exec(stdout)?.[1]
      },'Timed out waiting for desktop handshake')
    },
    async close(){
      child.stdin.end()
      const result=await Promise.race([closed,pause(5000,null,{ref:false})])
      assert.deepEqual(result,{code:0,signal:null},session.log)
      assert.equal((stdout.match(/^CODEATLAS_READY /gm)??[]).length,1,session.log)
      running.delete(session)
    }
  }
  running.add(session)
  return session
}

async function ready(address,sha){
  let status
  try{
    return await until(async()=>{
      const response=await fetch(address+'/api/status',{signal:AbortSignal.timeout(2000)})
      status=await response.json()
      assert(!status.stats.error,status.stats.error)
      if(status.ready && status.sha===sha)return status
    },'Desktop index did not become ready for '+sha)
  }catch(error){throw Error(error.message+'\nLast status: '+JSON.stringify(status),{cause:error})}
}

function slowGit(){
  const shim=join(workspace,'git-shim')
  const bin=join(shim,'bin')
  const marker=join(shim,'started')
  const release=join(shim,'release')
  const actual=execFileSync(process.platform==='win32'?'where.exe':'which',['git'],{encoding:'utf8'}).trim().split(/\r?\n/)[0]
  write(join(shim,'Git.csproj'),'<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><OutputType>Exe</OutputType><ImplicitUsings>enable</ImplicitUsings><AssemblyName>git</AssemblyName></PropertyGroup></Project>')
  write(join(shim,'NuGet.Config'),'<configuration><packageSources><clear /></packageSources></configuration>')
  write(join(shim,'Program.cs'),String.raw`using System.Diagnostics;
bool history=args.Contains("log") && args.Contains("--name-status");
bool blame=args.Contains("blame");
if(history && Environment.GetEnvironmentVariable("SLOW_HISTORY")=="resume")
{
    string seen=Environment.GetEnvironmentVariable("SLOW_GIT_STARTED")!+"-walks";
    File.AppendAllText(seen,args[^1]+"\n");
    if(args[^1].EndsWith("Earlier.cs"))
    {
        var end=DateTime.UtcNow.AddSeconds(80);
        while(!File.Exists(seen+".go") && DateTime.UtcNow<end) Thread.Sleep(30);
    }
}
if(Environment.GetEnvironmentVariable("SLOW_HISTORY") is string mode ? mode=="1" && (history || blame) : args.Contains("ls-tree"))
{
    string marker=Environment.GetEnvironmentVariable("SLOW_GIT_STARTED")!;
    if(blame) marker=Path.Combine(Path.GetDirectoryName(marker)!, "blame-"+Environment.ProcessId);
    File.WriteAllText(marker, Environment.ProcessId.ToString());
    if(history){
        using var output=Console.OpenStandardOutput();
        output.Write(System.Text.Encoding.UTF8.GetBytes("@"+args[^3]+"\0\0Mía\02026-12-17T00:00:00Z\0First version\0\nA\0"+args[^1]+"\0"));
        output.Flush();
    }
    var until=DateTime.UtcNow.AddSeconds(25);
    while(!File.Exists(Environment.GetEnvironmentVariable("SLOW_GIT_RELEASE")) && DateTime.UtcNow<until) Thread.Sleep(25);
    return 1;
}
var info=new ProcessStartInfo(Environment.GetEnvironmentVariable("SLOW_GIT_REAL")!) { UseShellExecute=false };
foreach(var arg in args) info.ArgumentList.Add(arg);
using var child=Process.Start(info)!;
child.WaitForExit();
return child.ExitCode;`)
  execFileSync('dotnet',['build',join(shim,'Git.csproj'),'-o',bin,'--configfile',join(shim,'NuGet.Config')],{timeout:30000})
  const pathKey=Object.keys(env).find(key=>key.toLowerCase()==='path')??'PATH'
  return {marker,release,env:{[pathKey]:bin+delimiter+env[pathKey],SLOW_GIT_REAL:actual,
    SLOW_GIT_STARTED:marker,SLOW_GIT_RELEASE:release}}
}

try{
  mkdirSync(repo)
  mkdirSync(cwd)
  git('init','-q','-b','main')
  git('config','core.autocrlf','false')
  write(join(project,'ProjectSettings','ProjectVersion.txt'),'m_EditorVersion: 6000.0.79f1\n')
  write(join(repo,'Sibling','ProjectSettings','ProjectVersion.txt'),'m_EditorVersion: 6000.0.2f1\n')
  write(join(project,'Assets','Fixture.asmdef'),'{"name":"Fixture"}\n')
  const game='Unity Project/Assets/Game.cs'
  write(join(repo,game),'using System.Collections.Generic; public class Game { public List<int> Items => new(); }\n')
  write(join(repo,'README.txt'),'not C#\n')
  git('add','.')
  git('commit','-qm','Unity fixture')
  const primary=git('rev-parse','HEAD')
  git('remote','add','origin','https://fixture:placeholder-password@github.com/Fixture/Example.git')
  git('update-ref','refs/heads/develop',primary)
  git('update-ref','refs/remotes/origin/develop',primary)
  git('update-ref','refs/remotes/origin/main',primary)
  git('symbolic-ref','refs/remotes/origin/HEAD','refs/remotes/origin/main')
  const first=inspect(join(project,'Assets'))
  assert.deepEqual({...first,path:resolve(first.path)}, {path:resolve(repo),name:'repo',branch:'origin/develop',
    branches:['develop','main','origin/develop','origin/main'],unity:true,unityRefs:null,github:'Fixture/Example',files:1})

  const rsp=join(project,'Library','Bee','artifacts','200b0aEDbg.dag','Fixture.rsp')
  const sibling=join(repo,'Sibling','Library','Bee','artifacts')
  write(join(sibling,'200b0aPDbg.dag','Fixture.rsp'),'-define:UNITY_EDITOR\n')
  write(join(sibling,'UnusedE.dag','Fixture.dll.mvfrm.rsp'),'-define:UNITY_EDITOR\n')
  write(join(dirname(rsp),'Fixture.dll.mvfrm.rsp'),'ignored by the editor compiler\n')
  assert.equal(inspect(repo).unityRefs,null)
  const cachedArgs=['--offline','--unity','--ref','main','--cache-dir',join(workspace,'cache')]
  async function index(){
    const session=desktop(cachedArgs)
    const {stats}=await ready(await session.address(),primary)
    await session.close()
    return stats
  }
  const beforeBee=await index()
  assert.equal(beforeBee.unityHealth.source,'git')
  assert.equal(beforeBee.cache.state,'saved')
  write(rsp,`-define:UNITY_EDITOR\n-r:"${join(dirname(atlas),'CodeAtlas.dll')}"\n`)
  assert.equal(resolve(inspect(project).unityRefs),resolve(project))
  assert.equal(resolve(inspect(repo).unityRefs),resolve(project))
  const runtime=execFileSync('dotnet',['--list-runtimes'],{encoding:'utf8'})
  const [,version,root]=[...runtime.matchAll(/^Microsoft\.NETCore\.App (10\.\S+) \[(.+)\]\r?$/gm)].at(-1)
  const core=join(root,version,'System.Private.CoreLib.dll')
  write(rsp,'-define:UNITY_EDITOR\n-r:"'+core+'"\n')
  for(const state of ['saved','hit']){
    const stats=await index()
    assert.equal(stats.cache.state,state)
    assert.equal(stats.unityHealth.source,'bee')
    assert.equal(stats.unityHealth.editorDagKind,'EDbg')
    assert.equal(stats.unityHealth.responseFiles,1)
    assert.equal(stats.unityHealth.matchedProfiles,1)
    assert.equal(stats.progress.errors,0)
  }
  // A recent project saved with an empty folder must re-probe the local import.
  write(rsp,'  /define:UNITY_EDITOR;EDITOR_TEST\n/reference:"'+join(dirname(atlas),'CodeAtlas.dll')+'"\n-r:"missing/UnityEngine.CoreModule.dll"\n')
  write(join(project,'Library','Bee','artifacts','NewerE.dag','Other.rsp'),'-define:UNITY_EDITOR\n')
  const detected=desktop(['--offline','--unity','--ref','main'])
  const detectedStats=(await ready(await detected.address(),primary)).stats
  assert.equal(detectedStats.unityHealth.source,'bee')
  assert.equal(detectedStats.unityHealth.editorDags,2)
  assert.equal(detectedStats.unityHealth.projects,2)
  assert.equal(detectedStats.unityHealth.projectsWithEditorData,1)
  assert.equal(detectedStats.unityHealth.editorVersion,'6000.0.79f1')
  assert.equal(detectedStats.unityHealth.editorDagKind,'EDbg')
  assert.equal(detectedStats.unityHealth.responseFiles,2)
  assert.equal(detectedStats.unityHealth.matchedProfiles,1)
  assert.equal(detectedStats.unityHealth.withEditorDefine,1)
  assert.equal(detectedStats.unityHealth.referenceRows,2)
  assert.equal(detectedStats.unityHealth.missingEngineDlls,1)
  assert.equal(detectedStats.unityHealth.coreModule,false)
  assert.match(detectedStats.unityHealth.advice,/UnityEngine.CoreModule/)
  await detected.close()
  rmSync(rsp)
  write(join(project,'unity-references.json'),'{}')
  assert.equal(inspect(project).unityRefs,null,'Invalid reference data should fall back to basic Unity mode')
  git('update-ref','-d','refs/remotes/origin/develop')
  assert.equal(inspect(repo).branch,'develop')
  git('update-ref','-d','refs/heads/develop')
  assert.equal(inspect(repo).branch,'origin/main')

  const canonical=process.platform==='win32'?resolve(first.path).toUpperCase():resolve(first.path)
  const preferred=20000+createHash('sha256').update(canonical).digest().readUInt32BE()%20000
  const sidecar=desktop(['--offline','--ref','main'])
  const address=await sidecar.address()
  assert.equal(address,'http://127.0.0.1:'+preferred)
  const status=await ready(address,primary)
  assert.equal(status.stats.progress.errors,0,'Standalone output must contain usable Roslyn references')
  const page=await fetch(address+'/')
  assert.equal(page.status,200)
  assert.match(await page.text(),/CodeAtlas/)
  assert.equal((await fetch(address+'/app.js')).status,200)

  const collision=desktop(['--offline','--ref','main'])
  const alternate=await collision.address()
  assert.notEqual(alternate,address)
  await ready(alternate,primary)
  await collision.close()
  await sidecar.close()
  const restart=desktop(['--offline','--ref','main'])
  assert.equal(await restart.address(),address)
  await restart.close()
  // Interrupt only our isolated fixture process, without the normal stdin close.
  const recoverArgs=['--offline','--ref','main','--cache-dir',join(workspace,'recovery-cache')]
  const interrupted=desktop(recoverArgs)
  await ready(await interrupted.address(),primary)
  assert(interrupted.child.kill('SIGKILL'))
  await interrupted.closed
  running.delete(interrupted)
  const reopened=desktop(recoverArgs)
  assert.equal(await reopened.address(),address)
  const restored=await ready(address,primary)
  assert.equal(restored.stats.cache.state,'hit')
  assert.equal(restored.stats.progress.errors,0)
  await reopened.close()
  console.log('PASS reopen after abrupt backend exit restores the correct cached revision')
  assert.deepEqual(readdirSync(cwd),[],'Desktop should work without writing to its working directory')
  assert.throws(()=>execFileSync(command,[...entry,'--desktop','--repo',repo,'--port','5318'],{cwd,env,stdio:'pipe',timeout:5000}),
    error=>error.status===2 && error.stderr.toString().includes('omit --port'))

  const remote=join(workspace,'remote.git')
  const author=join(workspace,'author')
  gitAt(workspace,['clone','--bare',repo,remote])
  gitAt(workspace,['clone',remote,author])
  write(join(author,game),'public class RemoteGame {}\n')
  gitAt(author,['add',game])
  gitAt(author,['commit','-qm','Remote update'])
  const newest=gitAt(author,['rev-parse','HEAD'])
  gitAt(author,['push','origin','main'])
  git('remote','set-url','origin',remote)
  git('config','--add','remote.origin.fetch','+refs/heads/*:refs/heads/injected/*')
  write(join(repo,game),'uncommitted checkout text\n')
  const before=git('status','--porcelain')
  const manual=desktop(['--ref','origin/main','--watch','0'])
  const url=await manual.address()
  const original=await ready(url,primary)
  assert.equal(original.stats.lastFetchSuccess,null)
  const postFetch=()=>fetch(url+'/api/branches/fetch',{method:'POST',headers:{Origin:url,
    'Content-Type':'application/json','X-CodeAtlas-Session':original.stats.serverId},body:'{}'})
  const pinned=()=>fetch(url+'/api/status?stay=true&sha='+primary).then(res=>res.json())
  await pinned()
  const success=await postFetch()
  assert.equal(success.status,200)
  const timestamp=(await success.json()).lastFetchSuccess
  assert(Number.isFinite(Date.parse(timestamp)))
  await ready(url,newest)
  const old=await pinned()
  assert.equal(old.sha,primary)
  assert.equal(old.stats.mainSha,newest)
  git('remote','set-url','origin',join(workspace,'unavailable'))
  assert.equal((await postFetch()).status,502)
  assert.equal((await pinned()).stats.lastFetchSuccess,timestamp)
  await manual.close()
  git('remote','set-url','origin',remote)
  git('update-ref','refs/remotes/origin/main',primary)
  const fetcher=desktop(['--ref','origin/main','--auto-fetch','1'])
  const fetchAddress=await fetcher.address()
  const fetched=await ready(fetchAddress,newest)
  assert.equal(fetched.stats.autoFetch,1)
  assert(Number.isFinite(Date.parse(fetched.stats.autoFetchAt)))
  assert.equal(fetched.stats.autoFetchError,null)
  assert.equal(git('rev-parse','refs/remotes/origin/main'),newest)
  assert.equal(git('rev-parse','HEAD'),primary)
  assert.equal(git('for-each-ref','refs/heads/injected/'),'')
  assert.equal(git('status','--porcelain'),before)
  assert.equal(readFileSync(join(repo,game),'utf8'),'uncommitted checkout text\n')
  assert(!existsSync(join(repo,'.git','FETCH_HEAD')))
  git('remote','set-url','origin',join(workspace,'redacted-missing-origin'))
  await until(async()=>{
    const response=await fetch(fetchAddress+'/api/status',{signal:AbortSignal.timeout(2000)})
    const status=await response.json()
    if(!status.stats.autoFetchError)return
    assert.equal(status.stats.autoFetchError,'Automatic fetch of origin did not complete.')
    assert(Date.parse(status.stats.autoFetchAt)>=Date.parse(fetched.stats.autoFetchAt))
    assert.equal(status.sha,newest)
    return true
  },'Automatic fetch error did not appear in status')
  await fetcher.close()

  const slow=slowGit()
  const historyMarker=slow.marker+'-history'
  const history=desktop(['--offline','--ref','main'],{...slow.env,SLOW_HISTORY:'1',SLOW_GIT_STARTED:historyMarker})
  const historyUrl=await history.address()
  await ready(historyUrl,primary)
  const abort=new AbortController()
  const response=await fetch(historyUrl+'/api/file-history?'+new URLSearchParams({sha:primary,path:game,stream:true}),
    {signal:AbortSignal.any([abort.signal,AbortSignal.timeout(8000)])})
  assert.equal(response.status,200)
  const reader=response.body.pipeThrough(new TextDecoderStream()).getReader()
  let firstLine=''
  while(!firstLine.includes('\n')){
    const {done,value}=await reader.read()
    assert(!done,'History must deliver a complete record before Git exits')
    firstLine+=value
  }
  const firstVersion=JSON.parse(firstLine.split('\n')[0]).item
  assert.equal(firstVersion.author,'Mía')
  assert.equal(firstVersion.sha,primary)
  const historyPid=Number(readFileSync(historyMarker,'utf8'))
  process.kill(historyPid,0)
  abort.abort()
  await until(()=>{
    try{process.kill(historyPid,0);return false}catch(e){return e.code==='ESRCH'}
  },'Stopped history must terminate Git')
  console.log('PASS file history arrives before slow Git finishes and abort releases Git')

  // Both blame slots are busy. The document catalog must remain usable,
  // and navigating away should terminate the blocked Git processes.
  const leave=new AbortController()
  const pending=Promise.allSettled(Array.from({length:2},()=>fetch(
    historyUrl+'/api/blame?'+new URLSearchParams({sha:primary,path:game}),{signal:leave.signal})))
  try{
    const pids=await until(()=>{
      const markers=readdirSync(dirname(historyMarker)).filter(name=>name.startsWith('blame-'))
      return markers.length===2&&markers.map(name=>Number(name.slice(6)))
    },'Two blame processes did not start')
    const docs=await fetch(historyUrl+'/api/documents?sha='+primary,{signal:AbortSignal.timeout(5000)})
    assert.equal(docs.status,200)
    assert((await docs.json()).includes('Unity Project/Assets/Fixture.asmdef'))
    for(const pid of pids)process.kill(pid,0)
    leave.abort()
    for(const result of await pending){
      assert.equal(result.status,'rejected')
      assert.equal(result.reason.name,'AbortError')
    }
    await until(()=>pids.every(pid=>{
      try{process.kill(pid,0);return false}catch(error){return error.code==='ESRCH'}
    }),'Aborting both blame requests must terminate both Git processes')
  }catch(error){
    leave.abort()
    writeFileSync(slow.release,'')
    throw error
  }
  await history.close()
  console.log('PASS documents load during blocked blame and abort terminates both Git processes')
  // Opt in to the real 60-second timeout. Stall the second git log,
  // after the first rename has already been delivered to the browser.
  if(process.argv.includes('--history-resume')){
    const old='Unity Project/Assets/Earlier.cs'
    git('restore','--',game)
    git('switch','-qc','resume-fixture','main')
    git('mv',game,old)
    git('commit','-qm','Older rename')
    git('mv',old,game)
    git('commit','-qm','Current rename')
    const tip=git('rev-parse','HEAD')
    const resumed=desktop(['--offline','--ref','resume-fixture'],{...slow.env,SLOW_HISTORY:'resume'})
    const address=await resumed.address()
    await ready(address,tip)
    const walk=async offset=>{
      const result=await fetch(address+'/api/file-history?'+new URLSearchParams({sha:tip,path:game,stream:true,offset}),
        {signal:AbortSignal.timeout(75000)})
      return (await result.text()).trim().split('\n').map(line=>JSON.parse(line))
    }
    const first=await walk(0)
    assert.equal(first[0].item.message,'Current rename')
    assert.match(first[1].error,/Retry/i)
    const start=performance.now()
    writeFileSync(slow.marker+'-walks.go','')
    const tail=await walk(1)
    const walks=readFileSync(slow.marker+'-walks','utf8').trim().split(/\r?\n/)
    console.log('History retry after timeout',walks.length,'Git walks,',Math.round(performance.now()-start),'ms')
    assert.deepEqual(tail.pop(),{more:false})
    assert.deepEqual(tail.map(x=>x.item.message),['Older rename','Unity fixture'])
    assert.deepEqual(walks,[game,old,game])
    await resumed.close()
    git('switch','-q','main')
    console.log('PASS continued the same history traversal across timeout and two renames')
  }
  const closing=desktop(['--offline','--ref','main'],slow.env)
  let slowPid
  try{
    await closing.address()
    slowPid=await until(()=>existsSync(slow.marker)&&Number(readFileSync(slow.marker,'utf8')),'Slow Git fixture did not start indexing')
    await closing.close()
    assert.throws(()=>process.kill(slowPid,0),{code:'ESRCH'},'Desktop shutdown should terminate the active Git child')
  }finally{
    writeFileSync(slow.release,'')
  }
  console.log('PASS: desktop inspection, Unity fallback, launcher handshake, stable port and collision, semantic index, local fetch isolation, and EOF during indexing')
}catch(error){
  for(const session of running)console.error(session.log)
  throw error
}finally{
  for(const session of running){
    if(session.child.exitCode===null && session.child.signalCode===null)session.child.kill()
    await session.closed
  }
  rmSync(workspace,{recursive:true,force:true,maxRetries:5})
}
