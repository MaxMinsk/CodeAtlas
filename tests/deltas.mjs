// Run after dotnet build -c Release. Usage: node tests/deltas.mjs [path/to/CodeAtlas.dll]
import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {once} from 'node:events'
import {mkdirSync,mkdtempSync,readdirSync,rmSync,statSync,writeFileSync} from 'node:fs'
import {createServer} from 'node:net'
import {tmpdir} from 'node:os'
import {basename,dirname,join,resolve} from 'node:path'
import {setTimeout as pause} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'

const dll=process.argv[2]?resolve(process.argv[2])
  :fileURLToPath(new URL('../bin/Release/net10.0/CodeAtlas.dll',import.meta.url))
const workspace=mkdtempSync(join(tmpdir(),'CodeAtlas delta test '))
const repo=join(workspace,'repo')
const cache=join(workspace,'cache')
const changed='Assets/AFeature/Adjust.cs'
const anchor='Assets/AFeature/ZStable.cs'
const stable='Assets/CStable/Unit000.cs'
const git=(...args)=>execFileSync('git',args,{cwd:repo,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim()

function write(path,source){
  const file=join(repo,path)
  mkdirSync(dirname(file),{recursive:true})
  writeFileSync(file,source+'\n')
}

function commit(message){
  git('add','-A')
  git('-c','user.name=Delta Fixture','-c','user.email=fixture@example.invalid','commit','--no-gpg-sign','-qm',message)
  return git('rev-parse','HEAD')
}

function fixture(){
  mkdirSync(repo)
  git('init','-q','-b','develop')
  git('config','core.autocrlf','false')
  for(const [name,references] of [['AFeature',[]],['BConsumers',['AFeature']],['CStable',[]]]){
    write('Assets/'+name+'/'+name+'.asmdef',JSON.stringify({name,references,autoReferenced:false}))
  }
  write(changed,`namespace DeltaFixture;
public static class Switchboard {
    public static int Read() => Earlier();
    public static int Earlier() => 17;
    public static int Later() => 29;
}`)
  write(anchor,`namespace DeltaFixture;
public static class StableAnchor { public static int Run() => Switchboard.Read(); }`)
  for(let i=0;i<12;i++){
    write('Assets/BConsumers/Reader'+i+'.cs',`namespace DeltaFixture;
public static class Reader${i} { public static int Get() => Switchboard.Read() + ${i}; }`)
  }
  for(let i=0;i<92;i++){
    const name='Unit'+String(i).padStart(3,'0')
    write('Assets/CStable/'+name+'.cs',`namespace DeltaFixture;
public static class ${name} {
    public static int Convert(int score) => Scale(score) + Bias();
    private static int Scale(int input) => input * ${i+2};
    private static int Bias() => ${i*13+41};
}`)
  }
  write('Assets/CStable/Historical.cs','namespace DeltaFixture; public class HistoricalOnly {}')
  const earlier=commit('Historical workspace')
  git('mv','Assets/CStable/Historical.cs','Assets/CStable/Moved.cs')
  write('Assets/CStable/AAInserted.cs','namespace DeltaFixture; public class NewFile {}')
  write(changed,`namespace DeltaFixture;
public static class AddedLayout {
    public static int First() => 1;
    public static int Second() => First();
}
public static class Switchboard {
    public static int Read() => Later();
    public static int Earlier() => 17;
    public static int Later() => 29;
}`)
  const primary=commit('Current workspace')
  return {earlier,primary}
}

async function withServer(options,run){
  const probe=createServer().listen(0,'127.0.0.1')
  await once(probe,'listening')
  const port=String(probe.address().port)
  await new Promise(done=>probe.close(done))
  const origin='http://127.0.0.1:'+port
  const child=spawn('dotnet',[dll,'--repo',repo,'--unity','--offline','--cache-dir',cache,'--port',port,...options],
    {windowsHide:true})
  const closed=new Promise(done=>child.once('close',done))
  let spawnError,log=''
  child.on('error',error=>{spawnError=error})
  for(const stream of [child.stdout,child.stderr])stream.on('data',chunk=>{log=(log+chunk).slice(-12000)})
  async function request(route,query={},init={}){
    const response=await fetch(origin+'/api/'+route+'?'+new URLSearchParams(query),
      {...init,signal:AbortSignal.timeout(10_000)})
    const body=await response.text()
    assert.equal(response.status,200,route+' '+new URLSearchParams(query)+': '+body)
    return JSON.parse(body)
  }
  async function ready(revision){
    const deadline=Date.now()+60_000
    while(Date.now()<deadline){
      if(spawnError)throw spawnError
      if(child.exitCode!==null || child.signalCode!==null)throw Error('CodeAtlas exited before indexing')
      try{
        const status=await request('status',revision?{revision,details:true}:{details:true})
        assert(!status.stats.error,status.stats.error)
        if(status.ready && !status.stats.busy)return status
      }catch(error){
        if(error.cause?.code!=='ECONNREFUSED')throw error
      }
      await pause(50)
    }
    throw Error('Timed out waiting for '+(revision??'the primary snapshot'))
  }
  function open(status,id){
    return request('revision',{sha:status.sha,id},{
      method:'POST',
      headers:{Origin:origin,'Content-Type':'application/json','X-CodeAtlas-Session':status.stats.serverId},
      body:'{}'
    })
  }
  try{
    return await run({request,ready,open})
  }catch(error){
    error.message+='\nServer log:\n'+log
    throw error
  }finally{
    if(child.exitCode===null && child.signalCode===null && !spawnError)child.kill()
    await closed
  }
}

async function mapRequests(items,read){
  const result=[]
  for(let start=0;start<items.length;start+=24){
    result.push(...await Promise.all(items.slice(start,start+24).map(read)))
  }
  return result
}

const ordered=entries=>[...entries].sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)))
const declarationKey=({declaration,signature})=>
  JSON.stringify([declaration.file,declaration.line,declaration.column,declaration.kind,signature])

async function capture(server,status){
  const {sha,stats}=status
  const get=(route,query={})=>server.request(route,{sha,...query})
  const files=await mapRequests([...status.files].sort(),path=>get('file',{path}))
  const symbols=await mapRequests(Array.from({length:stats.progress.symbols},(_,id)=>id),id=>get('symbol/'+id))
  const keys=symbols.map((symbol,id)=>{
    assert.equal(symbol.id,id,'Symbol IDs must be dense')
    assert.equal(symbol.declaration.id,id,'Declaration links must use the indexed ID')
    return declarationKey(symbol)
  })
  assert.equal(new Set(keys).size,keys.length,'The fixture must have unique declarations')
  const search=await Promise.all([
    ['Switchboard','symbols'],['Earlier','text'],['AddedLayout','all'],['Reader','files'],['Unit091','all']
  ].map(async ([q,scope])=>({q,scope,hits:await get('search',{q,scope})})))
  function semantic(value){
    if(value===null || typeof value!=='object')return value
    if(Array.isArray(value))return value.map(semantic)
    return Object.fromEntries(Object.entries(value).map(([key,field])=>{
      if(key!=='id' || typeof field!=='number')return [key,semantic(field)]
      assert(keys[field],'Unresolved snapshot-local symbol ID '+field)
      return [key,keys[field]]
    }))
  }
  return {
    assemblies:await get('assemblies'),
    history:await get('history'),
    files:files.map(file=>({...semantic(file),members:ordered(semantic(file.members))})),
    symbols:ordered(symbols.map(item=>({
      ...semantic(item),
      usages:ordered(semantic(item.usages)),
      implementations:ordered(semantic(item.implementations)),
      calls:ordered(semantic(item.calls))
    }))),
    search:search.map(result=>({...result,hits:ordered(semantic(result.hits))})),
    diagnostics:stats.diagnostics,
    references:stats.references
  }
}

function cacheFiles(extension,sha){
  return readdirSync(cache,{recursive:true}).filter(path=>
    sha?basename(path)===sha+extension:path.endsWith(extension)).map(path=>join(cache,path))
}

async function readReview(primary,earlier,expected){
  return await withServer(['--ref','develop'],async server=>{
    const main=await server.ready()
    assert.equal(main.sha,primary)
    assert.equal((await server.open(main,earlier)).sha,earlier)
    const revision=await server.ready(earlier)
    assert.equal(revision.sha,earlier)
    assert.equal(revision.stats.review,true)
    assert.equal(revision.stats.cache.state,expected)
    assert.equal(revision.stats.cache.baseSha,primary)
    const before=await server.request('file',{sha:primary,path:anchor})
    const after=await server.request('file',{sha:earlier,path:anchor})
    const anchorId=file=>file.members.find(member=>member.declaration.label.includes('Run(')).declaration.id
    assert.notEqual(anchorId(before),anchorId(after),'Fixture must shift the ID of a stable declaration')
    return await capture(server,revision)
  })
}

try{
  const {earlier,primary}=fixture()
  const before=await readReview(primary,earlier,'saved')
  const [delta]=cacheFiles('.delta',earlier)
  const [full]=cacheFiles('.atlas',primary)
  assert(delta && full,'Expected one review delta and a primary snapshot on disk')
  assert.match(delta,/[\\/]review-deltas[\\/]/)
  assert.equal(cacheFiles('.atlas',earlier).length,0,'Review indexing must avoid a full snapshot for the revision')
  console.log('Branch '+statSync(full).size+' bytes, review delta '+statSync(delta).size+' bytes')
  assert(statSync(delta).size<statSync(full).size/2,'Review delta should be less than half the primary snapshot')
  const readSymbol=before.symbols.find(symbol=>symbol.name==='Read')
  const earlierSymbol=before.symbols.find(symbol=>symbol.name==='Earlier')
  const laterSymbol=before.symbols.find(symbol=>symbol.name==='Later')
  assert(readSymbol.usages.some(usage=>usage.file===anchor))
  assert(readSymbol.calls.some(call=>call.id===earlierSymbol.id))
  assert(earlierSymbol.usages.some(usage=>usage.file===changed))
  assert.equal(laterSymbol.usages.length,0)
  assert(before.search.find(result=>result.q==='Earlier').hits.some(hit=>hit.file===changed))
  assert.deepEqual(await readReview(primary,earlier,'hit'),before,'Restored revision differs from its initial index')

  await withServer(['--ref',earlier,'--no-cache'],async server=>{
    const independent=await server.ready()
    assert.equal(independent.sha,earlier)
    assert.equal(independent.stats.cache.state,'disabled')
    assert.deepEqual(await capture(server,independent),before,'Delta differs from a fresh full index')
  })

  writeFileSync(delta,'corrupt delta')
  assert.deepEqual(await readReview(primary,earlier,'saved'),before,'Corruption recovery changed the revision')
  assert(statSync(delta).size>'corrupt delta'.length,'The corrupt artifact should be replaced')

  write(stable,'namespace DeltaFixture; public static class Unit000 { public static int Convert(int score) => score + 349; }')
  const next=commit('Advance primary branch')
  git('merge-base','--is-ancestor',earlier,next)
  assert.deepEqual(await readReview(next,earlier,'saved'),before,'Rebasing the delta changed the historical index')
  assert.equal(cacheFiles('.atlas',earlier).length,0)
  assert.deepEqual(await readReview(next,earlier,'hit'),before,'Rebased delta did not survive restart')
  assert.equal(git('rev-parse','HEAD'),next)
  console.log('PASS: compact review delta, warm restart, full-index equivalence, corruption recovery, and new primary base')
}finally{
  rmSync(workspace,{recursive:true,force:true,maxRetries:3})
}
