// Run dotnet build -c Release, then node tests/revision-pool.mjs [path/to/CodeAtlas.dll].
import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {once} from 'node:events'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {createServer} from 'node:net'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {setTimeout as pause} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'

const dll=process.argv[2]?resolve(process.argv[2]):fileURLToPath(new URL('../bin/Release/net10.0/CodeAtlas.dll',import.meta.url))
const repo=mkdtempSync(join(tmpdir(),'CodeAtlas revision pool '))
const git=(...args)=>execFileSync('git',args,{cwd:repo,encoding:'utf8',stdio:'pipe'}).trim()
const source=name=>`public class ${name} { }`
function commit(name){
  writeFileSync(join(repo,'Marker.cs'),source(name)+'\n')
  git('add','Marker.cs')
  git('-c','user.name=Pool Fixture','-c','user.email=fixture@example.invalid','commit','--no-gpg-sign','-qm',name)
  return git('rev-parse','HEAD')
}

let child,closed,spawnError,log=''
try{
  git('init','-q','-b','main')
  const a=commit('RevisionA')
  const b=commit('RevisionB')
  const c=commit('RevisionC')
  const d=commit('RevisionD')
  const primary=commit('Primary')

  const probe=createServer().listen(0,'127.0.0.1')
  await once(probe,'listening')
  const {port}=probe.address()
  await new Promise(done=>probe.close(done))
  const origin='http://127.0.0.1:'+port
  child=spawn('dotnet',[dll,'--repo',repo,'--ref','main','--offline','--no-cache','--watch','1','--port',String(port)],{windowsHide:true})
  closed=new Promise(done=>child.once('close',done))
  child.on('error',error=>{spawnError=error})
  for(const stream of [child.stdout,child.stderr])stream.on('data',chunk=>log+=chunk)

  async function request(route,params={},expected=200,init={}){
    const response=await fetch(origin+'/api/'+route+'?'+new URLSearchParams(params),{...init,signal:AbortSignal.timeout(10000)})
    const text=await response.text()
    assert.equal(response.status,expected,route+' '+text)
    if(expected===200)return JSON.parse(text)
  }
  async function ready(sha,review=true){
    for(let i=0;i<240;i++){
      if(spawnError)throw spawnError
      if(child.exitCode!==null)throw Error('CodeAtlas exited before indexing')
      let state
      try{state=await request('status',review?{revision:sha}:{})}
      catch(error){if(error.cause?.code!=='ECONNREFUSED')throw error}
      assert(!state?.stats.error,state?.stats.error)
      if(state?.ready && !state.stats.busy && state.sha===sha)return state
      await pause(50)
    }
    throw Error('Timed out waiting for '+sha)
  }
  const first=await ready(primary,false)
  const headers={Origin:origin,'Content-Type':'application/json','X-CodeAtlas-Session':first.stats.serverId}
  async function open(id,sha=primary){
    const result=await request('revision',{id,sha},200,{method:'POST',headers,body:'{}'})
    assert.equal(result.sha,id)
  }
  async function file(sha,name){
    const result=await request('file',{sha,path:'Marker.cs'})
    assert.equal(result.lines[0],source(name))
  }
  const buildsFor=sha=>log.split(/\r?\n/).filter(line=>line.endsWith(' '+sha.slice(0,7))).length

  await Promise.all([open(a),open(b),open(a)])
  await Promise.all([ready(a),ready(b)])
  await Promise.all([file(a,'RevisionA'),file(b,'RevisionB'),file(primary,'Primary')])
  const {monitor}= (await request('status')).stats
  assert.equal(monitor.retained,2)
  assert.equal(monitor.active,2)
  assert.equal(monitor.capacity,3)
  assert.equal(buildsFor(a),1,'Concurrent opens of the same SHA should share one build')
  assert.equal(buildsFor(b),1)

  await open(c)
  await ready(c)
  await file(a,'RevisionA')
  await file(b,'RevisionB')
  await open(d)
  await ready(d)
  await request('status',{revision:c},410)
  await Promise.all([file(a,'RevisionA'),file(b,'RevisionB'),file(d,'RevisionD'),file(primary,'Primary')])
  assert.equal((await request('status')).stats.monitor.retained,3)

  const next=commit('MovedPrimary')
  await ready(next,false)
  await Promise.all([file(a,'RevisionA'),file(b,'RevisionB'),file(next,'MovedPrimary')])
  await open(c,next)
  await ready(c)
  await file(c,'RevisionC')
  await request('status',{revision:d},410)
  assert.equal(buildsFor(c),2,'An evicted revision should be reopenable')
  assert.equal(git('symbolic-ref','--short','HEAD'),'main')
  assert.equal(git('rev-parse','HEAD'),next)
  const starts=log.split(/\r?\n/).filter(line=>line.startsWith('Ready: ') || / [a-f0-9]{7}$/.test(line))
  assert(starts.length>=12)
  for(let i=0;i<starts.length;i++)assert.equal(starts[i].startsWith('Ready: '),i%2===1,'Builds must run serially')
  console.log('PASS: concurrent revision opens, independent tabs, bounded LRU, and primary branch refresh')
}catch(error){
  console.error('Server log:\n'+log)
  throw error
}finally{
  if(child && child.exitCode===null && child.signalCode===null && !spawnError)child.kill()
  if(closed)await closed
  rmSync(repo,{recursive:true,force:true,maxRetries:3})
}
