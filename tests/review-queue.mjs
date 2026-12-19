// node tests/review-queue.mjs [path/to/CodeAtlas.dll]
// A larger historical commit keeps Roslyn occupied while the UI selects other diffs.
import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {setTimeout as pause} from 'node:timers/promises'
import {inflateRawSync} from 'node:zlib'

const dll=resolve(process.argv[2]??'bin/Release/net10.0/CodeAtlas.dll')
const repo=mkdtempSync(join(tmpdir(),'CodeAtlas review queue '))
const env={...Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_|^ATLAS_START_DIR$/i.test(key))),
  GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(repo,'gitconfig'),GIT_ALLOW_PROTOCOL:'file'}
const git=(args,input)=>execFileSync('git',args,{cwd:repo,env,input,stdio:'pipe',encoding:'utf8'}).trim()
let child,closed,log='',origin
async function report(){
  const response=await fetch(origin+'/api/diagnostics.zip')
  assert.equal(response.status,200)
  const zip=Buffer.from(await response.arrayBuffer())
  const entry=zip.readUInt32LE(zip.length-6)
  assert.equal(zip.subarray(entry+46,entry+46+zip.readUInt16LE(entry+28)).toString(),'diagnostics.json')
  const header=zip.readUInt32LE(entry+42)
  const data=header+30+zip.readUInt16LE(header+26)+zip.readUInt16LE(header+28)
  const bytes=zip.subarray(data,data+zip.readUInt32LE(entry+20))
  return JSON.parse((zip.readUInt16LE(entry+10)===8?inflateRawSync(bytes):bytes).toString())
}
function fixture(){
  git(['init','-qb','main'])
  const history=[]
  function file(path,value){
    history.push('M 100644 inline '+path,'data '+Buffer.byteLength(value),value)
  }
  for(const name of ['PullD','PullC','PullB','Slow','First','Second','Latest','Main']){
    history.push('commit refs/heads/main','committer Fixture <fixture@example.invalid> 1710000000 +0000',
      'data '+name.length,name,'deleteall')
    file('Marker.cs','public class '+name+' {}')
    if(name==='Slow'){
      for(let i=0;i<10000;i++)
        file('File'+i+'.cs','public class Type'+i+' { public int Twice(int n) => 2*n; }')
    }
    history.push('')
  }
  history.push('done','')
  git(['fast-import','--quiet'],history.join('\n'))
  const [sha,latest,second,first,slow,pullB,pullC,pullD]=git(['rev-list','HEAD']).split(/\r?\n/)
  git(['remote','add','origin','https://github.com/Fixture/Queue.git'])
  for(const [i,id] of [slow,pullB,pullC,pullD].entries())git(['update-ref','refs/pull/'+(i+1)+'/head',id])
  return {sha,latest,second,first,slow,pullB,pullC,pullD}
}

async function run({sha,latest,second,first,slow,pullB,pullC,pullD},single){
  log=''
  git(['remote','set-url','origin','https://github.com/Fixture/Queue.git'])
  env.CODEATLAS_REVIEW_CAPACITY=single?'1':'3'
  const managed=dll.endsWith('.dll')
  child=spawn(managed?'dotnet':dll,[...(managed?[dll]:[]),'--desktop','--repo',repo,
    '--ref','main','--no-cache','--watch','0'],{cwd:repo,env,windowsHide:true})
  closed=new Promise(done=>child.once('close',done))
  for(const stream of [child.stdout,child.stderr])stream.on('data',data=>{log+=data})
  async function until(check,description,timeout=20000){
    const deadline=Date.now()+timeout
    while(Date.now()<deadline){
      if(child.exitCode!==null || child.signalCode!==null)throw Error('Backend stopped')
      const result=await check()
      if(result)return result
      await pause(20)
    }
    throw Error('Timed out waiting for '+description)
  }
  origin=await until(()=>/^CODEATLAS_READY (http:\/\/127\.0\.0\.1:\d+)\r?$/m.exec(log)?.[1],'launcher handshake')
  async function request(route,params={},expected=200,init={}){
    const res=await fetch(origin+'/api/'+route+'?'+new URLSearchParams(params),
      {...init,signal:AbortSignal.timeout(10000)})
    assert.equal(res.status,expected,route+' '+JSON.stringify(params))
    if(expected===200)return res.json()
    await res.arrayBuffer()
  }
  const status=(id,expected)=>request('status',{sha:id,revision:id},expected)
  const stats=await until(async()=>{
    const state=await request('status')
    return state.ready && state.stats
  },'primary')
  // The launcher detected the fixture GitHub slug. Advertise local pull refs
  // from the fixture itself, with only the file protocol enabled.
  git(['remote','set-url','origin',repo])
  const post={method:'POST',headers:{Origin:origin,'Content-Type':'application/json',
    'X-CodeAtlas-Session':stats.serverId},body:'{}'}
  const open=(id,client,order,keepSource=true,expected=200)=>
    request('revision',{id,sha,client,order,keepSource},expected,post)
  const release=(id,client,order)=>request('revision/release',{id,client,order},200,post)
  const [a,b,c,d,e]=Array.from({length:5},()=>randomUUID().replaceAll('-',''))
  const pull=(number,id,order,expected=200)=>request('revision',{
    sha,id,client:a,number,order,keepSource:true,repo:'Fixture/Queue',source:'git'
  },expected,post)
  const monitor=async()=>(await request('status',{sha})).stats.monitor
  const item=async id=>(await monitor()).items.find(x=>x.sha===id)
  if(single){
    // Queue B, then C behind a busy worker. C wins the foreground slot.
    // B must retain its preview until C releases the only available slot.
    await pull(1,slow,1)
    await until(async()=>(await item(slow))?.state==='indexing','first build')
    await pull(2,pullB,2)
    await pull(3,pullC,3)
    assert.equal((await item(pullC)).position,1)
    await until(async()=>(await item(pullC))?.state==='ready','selected pull',90000)
    await pause(200)
    const current=await monitor()
    assert.equal(current.capacity,1)
    assert.equal(current.retained,1)
    assert.equal(current.running,null)
    assert.equal(current.queued,1)
    assert.equal((await status(pullC)).ready,true)
    assert.equal((await status(pullB)).preview,true)
    await release(pullC,a,3)
    await until(async()=>(await item(pullB))?.state==='ready','released queue resumes')
    assert.equal((await monitor()).retained,1)
    assert.equal((await report()).background.pr.enqueued,3)
    console.log('PASS: one-slot review protects selection, retains queued preview and resumes on release')
    return
  }
  await request('revision/release',{id:slow,client:a,order:1},403,{method:'POST'})
  await open(slow,a,1)
  await until(async()=>(await status(slow)).stats.monitor.running===slow,'long build')
  await open(slow,b,1)
  await release(slow,a,1)
  await open(first,c,1)
  await open(second,d,1)
  await open(latest,e,1)
  const queued=await until(async()=>{
    const state=await status(latest)
    return state.preview && state.stats.monitor
  },'queued file preview')
  assert.equal(queued.running,slow)
  assert.equal(queued.queued,3)
  assert.equal(queued.items.find(x=>x.sha===latest).position,1)
  const preview=await request('file',{sha:latest,path:'Marker.cs'})
  assert.equal(preview.pending,true)
  assert.equal(preview.lines[0],'public class Latest {}')
  assert(!preview.tokens.flat().some(t=>t?.id!=null))
  // The newest order wins even when a stale admission/release arrives late.
  await open(latest,c,2)
  await status(first,410)
  await open(first,c,1,true,410)
  await release(first,c,1)
  await open(latest,e,2,false)
  await release(latest,e,1)
  await release(latest,c,2)
  await release(slow,b,1)
  await status(slow,410)
  await until(async()=>(await status(latest)).ready,'explicit open survives automatic releases')
  await until(async()=>(await status(second)).ready,'independent page still completes')
  for(const [id,name] of [[sha,'Main'],[latest,'Latest'],[second,'Second']]){
    const file=await request('file',{sha:id,path:'Marker.cs'})
    assert.equal(file.lines[0],'public class '+name+' {}')
    assert(file.tokens.flat().some(t=>t?.declaration))
  }
  await release(first,c,3)
  await open(first,c,3,true,410)
  await status(first,410)
  const final=(await status(latest)).stats.monitor
  assert.equal(final.queued,0)
  assert.equal(final.running,null)
  assert.equal(final.retained,2)
  assert(final.items.every(x=>x.state==='ready'))
  await open(latest,c,4,false)
  const summary=await report()
  const pr=summary.background.pr
  assert.equal(pr.queued,0)
  assert.equal(pr.enqueued,4)
  assert.equal(pr.joined,3)
  assert.equal(pr.memoryHits,1)
  assert.equal(pr.cancelled,2)
  assert.equal(pr.currentBuild,null)
  assert.equal(pr.lastBuild.mode,'full')
  assert.equal(pr.lastBuild.fullReason,'nonUnity')
  assert(pr.lastBuild.timings.referencesMs>=0)
  const {fetchedObjects,...counters}=pr.lastBuild.timings
  assert.equal(fetchedObjects,false)
  assert.equal(counters.sourceFiles,1)
  assert(Object.values(counters).every(x=>Number.isInteger(x)&&x>=0))
  assert(pr.lastBuild.elapsedMs>=pr.lastBuild.queuedMs)
  assert(pr.lastBuild.queuedMs>=pr.lastBuild.previewMs)
  for(const hidden of [sha,slow,first,second,latest,a,b,c,d,e,stats.serverId,'Marker.cs'])
    assert(!JSON.stringify(summary).includes(hidden))
  assert.equal(git(['rev-parse','HEAD']),sha)
  console.log('PASS: queue above pool capacity, latest-first preview, per-page supersession, cancellation and shared owners')

  // Close the extra page. The explicit Latest tab still owns a reader slot.
  await release(second,d,1)
  await pull(1,slow,2)
  const started=await until(async()=>{
    const row=await item(slow)
    return row?.state==='indexing' && row.progress>0 && row
  },'partial PR index')
  const live=(await report()).background.pr.currentBuild
  assert.equal(live.fullReason,'nonUnity')
  assert.equal(live.changedFiles,10001)
  assert.equal(live.total,10001)
  assert(live.timings.sourceFiles>0)
  assert(live.stageLabel.length>0)
  await release(slow,a,2)
  assert((await item(slow))?.progress>=started.progress,'leaving a PR discarded its index')
  await pull(4,pullD,3)
  await pull(2,pullB,4)
  await until(async()=>(await status(pullB)).preview,'next PR preview')
  await release(pullB,a,4)
  await pull(3,pullC,5)
  assert.equal((await item(pullC)).position,1)
  assert.equal((await item(pullB)).position,2)
  // The fifth admission evicts the oldest unselected waiting PR, never
  // the running PR or another page's current selection.
  await open(first,b,2)
  assert.equal(await item(pullD),undefined)
  assert.equal((await item(slow)).state,'indexing')
  assert.equal((await item(pullC)).position,2)
  await release(first,b,2)
  await pull(2,pullB,6)
  await release(pullB,a,4)
  assert.equal((await item(pullB)).position,1)
  await pull(1,slow,7)
  assert((await item(slow)).progress>=started.progress)
  await release(slow,a,7)
  await until(async()=>!(await monitor()).building,'PRs finish without a viewer',90000)
  const after=(await report()).background.pr
  assert.equal(after.enqueued-pr.enqueued,5)
  assert.equal(after.cancelled-pr.cancelled,2)
  assert.equal(after.joined-pr.joined,2)
  await pull(1,pullB,8,409)
  const completed=await item(slow)
  // Small memory limits can evict the finished index. The job must still
  // have completed just once, and must never be reused for another SHA.
  if(completed)assert.equal(completed.state,'ready')
  const drained=await monitor()
  assert(drained.retained<=drained.capacity)
  if(drained.capacity>=3){
    assert.equal((await item(pullB)).state,'ready')
    assert.equal((await item(latest)).state,'ready')
  }
  console.log('PASS: PR selection changes retain progress, prioritise the selected preview and finish once per SHA')
}

async function stop(){
  if(!child)return
  child.stdin.end()
  if(!await Promise.race([closed.then(()=>true),pause(2500,false,{ref:false})]))child.kill()
  await closed
  child=null
}
try{
  const tips=fixture()
  await run(tips,true)
  await stop()
  await run(tips,false)
}catch(error){
  console.error(log.slice(-1500))
  throw error
}finally{
  await stop()
  rmSync(repo,{recursive:true,force:true,maxRetries:4})
}
