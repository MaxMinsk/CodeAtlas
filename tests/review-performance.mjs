// From the repo root: node tests/review-performance.mjs /path/to/CodeAtlas.dll
// The only Git objects used are local. Measure the same /revision path as
// reviews, excluding GitHub I/O. Four revisions exceed the ready cache size.
import {execFileSync,spawn} from 'node:child_process'
import assert from 'node:assert/strict'
import {resolve,join} from 'node:path'
import {rmSync} from 'node:fs'
import {setTimeout as pause} from 'node:timers/promises'
const n=42000, repo=execFileSync(process.execPath,['tests/unity-scale.mjs',''+n],{encoding:'utf8'}).trim()
const durations={saved:[],RAM:[],hit:[]}
const git=(...args)=>execFileSync('git',args,{cwd:repo,encoding:'utf8',stdio:'pipe'}).trim()
const ids=[git('rev-parse','HEAD')]
// --asmdef compares a PR with a real dependency change against the full build
// path in 0.2.0. Start each side with the same history and an empty cache.
const assemblyEdit=process.argv.includes('--asmdef')
const path='Assets/Module419/Unit41999.cs', src=git('show','HEAD:'+path)
for(let i=1;i<=4;i++){
 const s=src.replace('.Value();','.Value() + '+i+';')+'\n'
 const asmdef=JSON.stringify({name:'Module419',references:['Module418','Module0','Module'+i]})
 const config=assemblyEdit?['M 100644 inline Assets/Module419/Module419.asmdef','data '+Buffer.byteLength(asmdef),asmdef]:[]
 execFileSync('git',['fast-import','--quiet'],{cwd:repo,input:['commit refs/heads/develop','committer Load <load@example.invalid> 171000000'+i+' +0000','data 4','test','from '+ids[i-1],'M 100644 inline '+path,'data '+Buffer.byteLength(s),s,...config,'','done',''].join('\n')})
 ids.push(git('rev-parse','HEAD'))
}
const sha=ids.pop()
const dll=resolve(process.argv[2] || 'bin/Release/net10.0/CodeAtlas.dll')
const launched=performance.now()
const server=spawn('dotnet',[dll,'--desktop','--repo',repo,'--ref','develop','--watch','0','--cache-dir',join(repo,'test-cache'),'--unity','--offline'],{windowsHide:true,env:{...process.env,DOTNET_GCHeapHardLimit:'78000000'}})
let output='',base,headers
server.stdout.on('data',chunk=>output+=chunk)
server.stderr.on('data',chunk=>output+=chunk)
const closed=new Promise(done=>server.once('close',done))
async function req(route,params={},post=false){
 const r=await fetch(base+'/api/'+route+'?'+new URLSearchParams(params),post?{method:'POST',headers,body:'{}'}:{})
 if(!r.ok){const err=Error(r.status+' '+(await r.text()).slice(0,160));err.status=r.status;throw err}
 return r.json()
}
async function ready(id){
 let last
 for(let i=0;i<9000;i++){
  const state=await req('status',id?{revision:id,sha:id}:{sha})
  if(state.stats.error)throw Error(state.stats.error)
  if(state.ready)return state.stats
  const label=state.stats.progress.label
  if(last!==label){console.log('phase',label,state.stats.elapsed,'s',state.stats.managed,'MiB');last=label}
  await pause(id?10:75)
 }
 throw Error('timeout')
}
try{
 for(let i=0;i<300&&!base;i++){base=/CODEATLAS_READY (http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1];if(!base)await pause(60)}
 if(!base)throw Error('No server')
 if(process.argv.includes('--preview')){
  // The last file in the fixture is readable from Git before binding finishes.
  const deadline=performance.now()+90000
  while(true){
   try{
    const file=await req('file',{path,sha,blame:false})
    assert(file.lines.join('\n').includes('.Value() + 4;'),'Preview returned the wrong commit')
    console.log('first source ms',Math.round(performance.now()-launched),'pending',!!file.pending)
    break
   }catch(error){
    if(error.status!==409||performance.now()>=deadline)throw error
    await pause(50)
   }
  }
 }
 const first=await ready()
 console.log('main',first.elapsed,first.indexedFiles,first.managed,first.peak,first.progress.errors,'bytes',first.cache.bytes,first.timings)
 headers={Origin:base,'Content-Type':'application/json','X-CodeAtlas-Session':first.serverId}
 const open=id=>req('revision',{id,sha},true)
 for(const i of assemblyEdit?[0,1,2,3]:[0,0,1,1,2,2,3,3,0,1,2,3]){
  const start=performance.now()
  const id=ids[i]
  const mem=(await req('status',{sha,revision:id}).catch(e=>{if(e.status!==410)throw e}))?.ready
  await open(id)
  const t=performance.now()
  const s=await ready(id)
  const file=await req('file',{sha:id,path})
  const ms=Math.round(performance.now()-start),mode=mem?'RAM':s.cache.state
  assert(file.lines.join('\n').includes(i?' + '+i+';':'.Value();'),'Wrong revision')
  assert.equal(s.progress.errors,0)
  const expected=assemblyEdit&&s.incremental.mode==='full'?420:1
  if(mode==='saved')assert.equal(s.incremental.rebuilt,expected,'Unexpected affected assembly count')
  if(s.timings && mode!=='RAM')assert.equal(s.timings.sourceFiles,mode==='saved'?(expected===1?1:n):0)
  durations[mode].push(ms)
  console.log(JSON.stringify({i,mode,admit:Math.round(t-start),ms,elapsed:s.elapsed,incremental:s.incremental,
    capacity:s.monitor.capacity,managed:s.managed,peak:s.peak,cachedFiles:s.unity?.cachedFiles,
    deltaBytes:s.cache.bytes,timings:s.timings}))
 }
 for(const [mode,samples] of Object.entries(durations)){
  if(assemblyEdit&&mode!=='saved')continue
  assert.equal(samples.length,4,mode)
  samples.sort((a,b)=>a-b)
  console.log(mode,'median ms',(samples[1]+samples[2])/2,'samples',samples)
 }
}catch(e){console.log(output.slice(-1200));throw e}
finally{server.stdin.end();if(!await Promise.race([closed.then(()=>true),pause(2000,false,{ref:false})]))server.kill();await closed;rmSync(repo,{recursive:true,force:true,maxRetries:3})}
