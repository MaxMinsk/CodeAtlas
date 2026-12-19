// Run dotnet build -c Release, then node tests/branches.mjs [path/to/CodeAtlas.dll].
import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {once} from 'node:events'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {createServer} from 'node:net'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {setTimeout as pause} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'

const atlas=process.argv[2]?resolve(process.argv[2]):fileURLToPath(new URL('../bin/Release/net10.0/CodeAtlas.dll',import.meta.url))
const repo=mkdtempSync(join(tmpdir(),'CodeAtlas branches '))
const env={...Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key))),
  GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(repo,'.gitconfig'),GIT_ALLOW_PROTOCOL:'file',
  GIT_AUTHOR_NAME:'Mía Chen',GIT_AUTHOR_EMAIL:'fixture@example.invalid',GIT_AUTHOR_DATE:'2026-12-16T12:00:00Z',
  GIT_COMMITTER_NAME:'Mía Chen',GIT_COMMITTER_EMAIL:'fixture@example.invalid',GIT_COMMITTER_DATE:'2026-12-16T12:00:00Z'}
const git=(args,input)=>execFileSync('git',args,{cwd:repo,env,input,encoding:'utf8',stdio:'pipe'}).trim()
const remoteBranch='origin/feature/café'
const localBranch='local/topic'

function fixture(){
  git(['init','-q','-b','main'])
  writeFileSync(join(repo,'Main.cs'),'public class MainOnly {}\n')
  git(['add','Main.cs'])
  git(['commit','--no-gpg-sign','-qm','Main tip'])
  const primary=git(['rev-parse','HEAD'])
  function tip(name,message){
    const blob=git(['hash-object','-w','--stdin'],`public class ${name} {}\n`)
    const tree=git(['mktree'],`100644 blob ${blob}\t${name}.cs\n`)
    return git(['commit-tree',tree,'-m',message])
  }
  const local=tip('LocalOnly','Local branch tip')
  const remote=tip('RemoteOnly','Remote branch tip')
  git(['update-ref','refs/heads/'+localBranch,local])
  git(['update-ref','refs/remotes/'+remoteBranch,remote])
  git(['symbolic-ref','refs/remotes/origin/HEAD','refs/remotes/'+remoteBranch])
  git(['update-ref','refs/remotes/mirror/ignored',local])
  return {primary,local,remote}
}

async function withServer(test){
  const probe=createServer().listen(0,'127.0.0.1')
  await once(probe,'listening')
  const {port}=probe.address()
  await new Promise(done=>probe.close(done))
  const origin='http://127.0.0.1:'+port
  const child=spawn('dotnet',[atlas,'--repo',repo,'--ref','main','--offline','--no-cache','--port',String(port)],{env,windowsHide:true})
  const exited=once(child,'exit')
  let log=''
  for(const stream of [child.stdout,child.stderr])stream.on('data',chunk=>log=(log+chunk).slice(-12000))
  async function request(route,params={},expected=200,init={}){
    const response=await fetch(origin+'/api/'+route+'?'+new URLSearchParams(params),{...init,signal:AbortSignal.timeout(10000)})
    const body=await response.text()
    assert.equal(response.status,expected,route+' '+body)
    if(expected===200)return JSON.parse(body)
  }
  async function ready(revision){
    for(let attempt=0;attempt<240;attempt++){
      if(child.exitCode!==null)throw Error('CodeAtlas exited before indexing.')
      let state
      try{state=await request('status',revision?{revision}:{})}
      catch(error){if(error.cause?.code!=='ECONNREFUSED')throw error}
      if(state?.ready && !state.stats.busy)return state
      await pause(50)
    }
    throw Error('Timed out waiting for '+(revision??'the main snapshot'))
  }
  try{await test({request,ready,origin})}
  catch(error){error.message+='\nServer log:\n'+log;throw error}
  finally{
    if(child.exitCode===null && child.signalCode===null)child.kill()
    await exited
  }
}

try{
  const {primary,local,remote}=fixture()
  const before=git(['status','--porcelain'])
  await withServer(async ({request,ready,origin})=>{
    const main=await ready()
    assert.equal(main.sha,primary)
    assert.equal(main.stats.mainSha,primary)
    const checkedOut=(await request('branches',{sha:primary})).filter(entry=>entry.checkedOut)
    assert.deepEqual(checkedOut.map(entry=>entry.name),['main'])
    assert.deepEqual((await request('branches',{sha:primary})).map(({name,remote,sha,author,date,message})=>
      ({name,remote,sha,author,date,message})),[
      {name:localBranch,remote:false,sha:local,author:'Mía Chen',date:'2026-12-16',message:'Local branch tip'},
      {name:'main',remote:false,sha:primary,author:'Mía Chen',date:'2026-12-16',message:'Main tip'},
      {name:remoteBranch,remote:true,sha:remote,author:'Mía Chen',date:'2026-12-16',message:'Remote branch tip'}
    ])
    await request('branches',{sha:'0'.repeat(primary.length)},409)
    const post=(id,branch,remote,expected=200)=>request('revision',{sha:primary,id,branch,remote},expected,{
      method:'POST',headers:{Origin:origin,'Content-Type':'application/json','X-CodeAtlas-Session':main.stats.serverId},body:'{}'
    })
    await post(remote,'origin/HEAD',true,409)
    await post(remote,remoteBranch,false,409)
    await post(local,remoteBranch,true,409)
    assert.equal((await post(remote,remoteBranch,true)).sha,remote)
    assert.deepEqual((await ready(remote)).files,['RemoteOnly.cs'])
    assert.equal((await post(local,localBranch,false)).sha,local)
    assert.deepEqual((await ready(local)).files,['LocalOnly.cs'])

    git(['update-ref','refs/remotes/'+remoteBranch,local])
    await post(remote,remoteBranch,true,409)
    assert.equal((await request('branches',{sha:primary})).find(branch=>branch.name===remoteBranch).sha,local)
    assert.equal((await post(local,remoteBranch,true)).sha,local)
    git(['update-ref','-d','refs/remotes/'+remoteBranch])
    await post(local,remoteBranch,true,409)
    assert.equal((await request('status')).sha,primary)
    const headers={Origin:origin,'Content-Type':'application/json','X-CodeAtlas-Session':main.stats.serverId}
    const change=(branch,id,expected,code=200)=>request('branches/default',{branch,id,remote:false,expected},code,
      {method:'POST',headers,body:'{}'})
    await request('branches/fetch',{},403,{method:'POST',headers,body:'{}'})
    await change(localBranch,primary,'main',409)
    await change(localBranch,local,'other',409)
    await request('branches/default',{branch:localBranch,id:local,remote:false,expected:'main'},403,{method:'POST'})
    await request('status',{stay:true,sha:primary})
    const history=()=>request('file-history',{sha:primary,path:'Main.cs',branch:true})
    assert.equal((await change(localBranch,local,'main')).branch,localBranch)
    // The picker has changed, but the first request may still read main.
    // The response must name the branch that actually owns the tip.
    const transitioning=await history()
    assert([primary,local].includes(transitioning.tip))
    assert.equal(transitioning.branch,transitioning.tip===primary?'main':localBranch)
    for(let i=0;i<150&&(await request('status')).sha!==local;i++)await pause(60)
    const updated=await request('status')
    assert.equal(updated.sha,local)
    assert.equal(updated.stats.branch,localBranch)
    const retained=await request('status',{stay:true,sha:primary})
    assert.equal(retained.stats.mainSha,local)
    assert.equal(retained.stats.mainBranch,localBranch)
    assert.equal(retained.sha,primary)
    assert.equal(retained.stats.branch,'main')
    const published=await history()
    assert.equal(published.branch,localBranch)
    assert.equal(published.tip,local)
    assert.deepEqual(published.items,[])
    assert.match((await request('file',{sha:primary,path:'Main.cs'})).lines[0],/MainOnly/)
    await change('main',primary,'main',409)
    // A missing blob makes the new selection fail deterministically. The
    // published history must keep the old label even after the watcher exits.
    const missing=git(['hash-object','--stdin'],'missing')
    const brokenTree=git(['mktree','--missing'],'100644 blob '+missing+'\tUnavailable.cs\n')
    const broken=git(['commit-tree',brokenTree,'-m','Not available'])
    git(['update-ref','refs/heads/unavailable',broken])
    await change('unavailable',broken,localBranch)
    for(let i=0;i<150&&!(await request('status')).stats.mainError;i++)await pause(60)
    const failed=(await request('status')).stats
    assert(failed.mainError)
    assert.equal(failed.defaultBranch,'unavailable')
    assert.equal(failed.mainBranch,localBranch)
    assert.equal(failed.mainSha,local)
    const afterFailure=await history()
    assert.equal(afterFailure.tip,local)
    assert.equal(afterFailure.branch,localBranch)
    await change('main',primary,'unavailable')
  })
  assert.equal(git(['symbolic-ref','--short','HEAD']),'main')
  assert.equal(git(['rev-parse','HEAD']),primary)
  assert.equal(git(['status','--porcelain']),before)
  console.log('PASS: local and origin branch tips, exact revision selection, moved/deleted branches and checkout isolation')
}finally{
  rmSync(repo,{recursive:true,force:true,maxRetries:3})
}
