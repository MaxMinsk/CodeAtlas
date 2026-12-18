// Real service and disposable Git fixture. Run from the CodeAtlas directory.
// node tests/soak.mjs [file-count] [updates] [seconds-between-updates] [dll] [--shared]
import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {once} from 'node:events'
import {rmSync} from 'node:fs'
import {createServer} from 'node:net'
import {tmpdir} from 'node:os'
import {basename,dirname,join,resolve} from 'node:path'
import {setTimeout as pause} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'

const count=Number(process.argv[2]??1000)
const cycles=Number(process.argv[3]??2)
const pace=Number(process.argv[4]??0)*1000
assert(Number.isInteger(count)&&count>=201&&count<=100000)
assert(Number.isInteger(cycles)&&cycles>0&&cycles<=1000)
assert(Number.isInteger(pace)&&pace>=0&&pace<=3600000)
const shared=process.argv.includes('--shared')
const dll=resolve(process.argv.slice(5).find(arg=>arg!=='--shared')??'bin/Release/net10.0/CodeAtlas.dll')
const repo=execFileSync(process.execPath,[fileURLToPath(new URL('unity-scale.mjs',import.meta.url)),String(count)],{encoding:'utf8'}).trim()
assert.equal(dirname(resolve(repo)),resolve(tmpdir()))
assert.match(basename(repo),/^CodeAtlas assembly load /)
const git=(...args)=>execFileSync('git',args,{cwd:repo,encoding:'utf8',stdio:'pipe'}).trim()
const unit=count-1, group=Math.floor(unit/100)
const path='Assets/Module'+group+'/Unit'+unit+'.cs'
const editPath=shared?'Assets/Module0/Unit0.cs':path
const initial=git('rev-parse','develop')
const original=git('show',initial+':'+path)
const edited=git('show',initial+':'+editPath)
const edit=cycle=>shared?edited.replace('=> 42;', '{ int x = '+cycle+'; return x + 42; }'):original+'\n// Version '+cycle
const interval=pace>60000?30:1
let child,closed,base,session,log='',requests=0,slowest=0
const report=message=>console.log(new Date().toISOString(),message)
async function start(){
  const probe=createServer().listen(0,'127.0.0.1')
  await once(probe,'listening')
  const port=String(probe.address().port)
  await new Promise(resolve=>probe.close(resolve))
  base='http://127.0.0.1:'+port
  child=spawn('dotnet',[dll,'--repo',repo,'--ref','develop','--unity','--watch',String(interval),
    '--offline','--cache-dir',join(repo,'.cache'),'--port',port],{windowsHide:true})
  closed=once(child,'close')
  for(const stream of [child.stdout,child.stderr])stream.on('data',chunk=>{log=(log+chunk).slice(-5000)})
}
async function stop(){
  if(child&&child.exitCode===null&&child.signalCode===null)child.kill()
  await closed
}
async function api(route,params={},expected=200,post=false){
  const start=performance.now()
  const response=await fetch(base+'/api/'+route+'?'+new URLSearchParams(params),{
    signal:AbortSignal.timeout(30000),...(post?{method:'POST',headers:{
      Origin:base,'Content-Type':'application/json','X-CodeAtlas-Session':session},body:'{}'}:{})})
  const body=await response.text()
  requests++
  slowest=Math.max(slowest,performance.now()-start)
  assert.equal(response.status,expected,route+' returned '+response.status+' '+body.slice(0,120))
  if(expected===200)return JSON.parse(body)
}
async function waitReady(sha,revision=false){
  let sawPreview=false
  const until=Date.now()+900000
  while(Date.now()<until){
    assert(child.exitCode===null&&child.signalCode===null,'Server exited')
    let s
    try{s=await api('status',{sha,...(revision?{revision:sha}:{})})}
    catch(e){if(e.cause?.code!=='ECONNREFUSED')throw e}
    if(s){
      assert(!s.stats.error,s.stats.error)
      if(s.sha===sha&&s.ready){
        session=s.stats.serverId
        assert.equal(s.stats.indexedFiles,count)
        assert.equal(s.stats.progress.errors,0)
        const {incremental:i,elapsed,memory,peak}=s.stats
        report((revision?'review':'branch')+' '+sha.slice(0,8)+' '+i.mode+' rebuilt='+i.rebuilt+' reused='+i.reused+
          ' elapsed='+elapsed+'s rss='+memory+'MiB peak='+peak+'MiB cache='+s.stats.cache.bytes+' bytes apiReused='+i.apiReused)
        return s.stats
      }
      if(s.sha===sha&&s.preview&&!sawPreview){
        const preview=await api('file',{sha,path})
        assert(preview.lines.join('\n').includes('class Unit'+unit+' '))
        report('Readable during indexing at '+s.stats.overall+'%')
        sawPreview=true
      }
    }
    await pause(interval>1?1500:150)
  }
  throw Error('Indexing timeout')
}
function update(parent,cycle){
  const message='Fixture update '+cycle
  const source=cycle%2?edit(cycle)+'\n':'Documentation '+cycle+'\n'
  const input=['commit refs/heads/develop','committer Fixture <fixture@example.invalid> '+(1710000000+cycle)+' +0000',
    'data '+message.length,message,'from '+parent,'M 100644 inline '+(cycle%2?editPath:'README.md'),
    'data '+Buffer.byteLength(source),source,'','done',''].join('\n')
  execFileSync('git',['fast-import','--quiet'],{cwd:repo,input,stdio:'pipe'})
  return git('rev-parse','develop')
}
async function verify(sha,version){
  const [file,hits,history]=await Promise.all([
    api('file',{sha,path}),api('search',{sha,scope:'files',q:'Unit'+unit+'.cs'}),api('history',{sha})])
  assert.equal(file.lines.join('\n').trim(),version&&!shared?edit(version):original)
  if(shared){
    const root=await api('file',{sha,path:editPath})
    assert.equal(root.lines.join('\n').trim(),version?edit(version):edited)
    const id=root.members.find(m=>m.declaration.label.includes('Value(')).declaration.id
    const target=await api('symbol/'+id,{sha})
    assert(target.usages.some(h=>h.file==='Assets/Module0/Unit1.cs'))
  }
  assert(hits.some(hit=>hit.file===path))
  assert(sha.startsWith(history[0].sha))
  const call=file.tokens.flat().find(t=>t?.style==='method'&&!t.declaration)
  assert(call&&Number.isInteger(call.id))
  const symbol=await api('symbol/'+call.id,{sha})
  assert(symbol.declaration.file.endsWith('/Unit'+(unit-1)+'.cs'))
  assert(symbol.usages.some(h=>h.file===path))
}
try{
  await start()
  let current=initial,version=0
  assert.equal((await waitReady(initial)).incremental.mode,'full')
  await verify(initial,0)
  for(let cycle=1;cycle<=cycles;cycle++){
    const started=Date.now()
    const old=current
    current=update(old,cycle)
    const index=await waitReady(current)
    assert.equal(index.incremental.mode,cycle%2?'partial':'unchanged')
    if(cycle%2)version=cycle
    assert.equal(index.incremental.rebuilt,cycle%2)
    if(shared&&cycle%2)assert.equal(index.incremental.apiReused,group)
    await verify(current,version)
    if(cycle===1){
      await api('file',{sha:initial,path},409)
      await api('revision',{sha:current,id:initial},200,true)
      const review=await waitReady(initial,true)
      assert.equal(review.cache.baseSha,current)
      if(shared)assert.equal(review.incremental.apiReused,group)
    }
    const until=started+(cycle===cycles?0:pace)
    do{
      await verify(initial,0)
      await verify(current,version)
      if(Date.now()>=until)break
      await pause(Math.min(60000,until-Date.now()))
    }while(Date.now()<until)
    report('Cycle '+cycle+'/'+cycles+' passed, '+requests+' responses, slowest '+Math.round(slowest)+'ms')
  }
  await stop()
  await start()
  assert.equal((await waitReady(current)).incremental.mode,cycles%2?'hit':'unchanged')
  await verify(current,version)
  if(cycles===1){
    await api('revision',{sha:current,id:initial},200,true)
    const restored=await waitReady(initial,true)
    assert.equal(restored.cache.state,'hit')
    await verify(initial,0)
  }
  report('PASS: independent revisions, live updates, call links, search, history, disk recovery')
}catch(error){
  console.error(log)
  throw error
}finally{
  await stop()
  rmSync(repo,{force:true,recursive:true,maxRetries:3})
}
