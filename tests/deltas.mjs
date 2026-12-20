// Run after dotnet build -c Release. Usage: node tests/deltas.mjs [path/to/CodeAtlas.dll]
// Optionally pass a second DLL to write the initial snapshot and delta with an older build.
import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {once} from 'node:events'
import {existsSync,mkdirSync,mkdtempSync,readdirSync,rmSync,statSync,symlinkSync,utimesSync,writeFileSync} from 'node:fs'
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
  write(changed,`using System.Linq;
namespace DeltaFixture;
public static class Switchboard {
    public static int Read() => Earlier();
    public static int Earlier() => 17;
    public static int Later() => 29;
    public static string[] Names(int[] values) => values.Select(n => n.ToString()).ToArray();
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
  const variants=[]
  for(let i=0;i<4;i++){
    write('Assets/CStable/Variant.cs',`namespace DeltaFixture; public class Variant { public int Get() => ${i}; }`)
    variants.push(commit('Historical variant '+i))
  }
  git('rm','Assets/CStable/Variant.cs')
  git('mv','Assets/CStable/Historical.cs','Assets/CStable/Moved.cs')
  write('Assets/CStable/AAInserted.cs','namespace DeltaFixture; public class NewFile {}')
  write(changed,`using System.Linq;
namespace DeltaFixture;
public static class AddedLayout {
    public static int First() => 1;
    public static int Second() => First();
}
public static class Switchboard {
    public static int Read() => Later();
    public static int Earlier() => 17;
    public static int Later() => 29;
    public static int[] Names(int[] values) => values.Select(n => n + 1).ToArray();
}`)
  const primary=commit('Current workspace')
  return {earlier,primary,variants}
}

async function withServer(options,run,backend=dll){
  const probe=createServer().listen(0,'127.0.0.1')
  await once(probe,'listening')
  const port=String(probe.address().port)
  await new Promise(done=>probe.close(done))
  const origin='http://127.0.0.1:'+port
  const child=spawn('dotnet',[backend,'--repo',repo,'--unity','--offline','--cache-dir',cache,'--port',port,...options],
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
  const assemblies=await get('assemblies')
  const lineCounts=new Map()
  for(const {assembly,lines} of files){
    if(assembly)lineCounts.set(assembly,(lineCounts.get(assembly)??0)+lines.length-Number(lines.at(-1)===''))
  }
  for(const unit of assemblies.assemblies)
    assert.equal(unit.lines,lineCounts.get(unit.name),'source lines for '+unit.name+' at '+sha)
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
    assemblies,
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

async function readReview(primary,earlier,expected,backend=dll){
  return await withServer(['--ref','develop'],async server=>{
    const main=await server.ready()
    assert.equal(main.sha,primary)
    assert.equal((await server.open(main,earlier)).sha,earlier)
    const revision=await server.ready(earlier)
    assert.equal(revision.sha,earlier)
    assert.equal(revision.stats.review,true)
    assert.equal(revision.stats.cache.state,expected)
    assert.equal(revision.stats.cache.baseSha,primary)
    const oldFile=await server.request('file',{sha:earlier,path:changed})
    const row=oldFile.lines.findIndex(line=>line.includes('values.Select'))
    const select=oldFile.tokens[row].find(t=>oldFile.lines[row].slice(t.start,t.start+t.length)==='Select')
    const hint=oldFile.hints[select.hint-1]
    assert.equal(hint.type,'IEnumerable<string>')
    assert.match(hint.signature,/Select/)
    const mainFile=await server.request('file',{sha:primary,path:changed})
    assert.equal(mainFile.hints.find(h=>h.signature?.includes('Select'))?.type,'IEnumerable<int>')
    const before=await server.request('file',{sha:primary,path:anchor})
    const after=await server.request('file',{sha:earlier,path:anchor})
    const anchorId=file=>file.members.find(member=>member.declaration.label.includes('Run(')).declaration.id
    assert.notEqual(anchorId(before),anchorId(after),'Fixture must shift the ID of a stable declaration')
    return await capture(server,revision)
  },backend)
}

// Isolate these assemblies from the scale fixture, while keeping all snapshots
// in the same repository. Each historical commit is compared with develop,
// never with whichever review was opened immediately before it.
async function checkReviewConfiguration(){
  const root='Assets/Config'
  const bee=join(workspace,'bee')
  const [,version,location]=[...execFileSync('dotnet',['--list-runtimes'],{encoding:'utf8'})
    .matchAll(/^Microsoft\.NETCore\.App (10\.\S+) \[(.+)\]\r?$/gm)].at(-1)
  const dag=join(bee,'Library/Bee/artifacts/configEDbg.dag')
  mkdirSync(dag,{recursive:true})
  for(const name of ['One','Two','Consumer','Stable','Optional','Extra']){
    writeFileSync(join(dag,name+'.rsp'),'-define:UNITY_EDITOR;'+name+'\n-r:"'+join(location,version,'System.Private.CoreLib.dll')+'"\n')
  }
  const options=['--include',root,'--unity-refs',bee]
  const unit=(name,...references)=>write(root+'/'+name+'/Unit.asmdef',
    JSON.stringify({name,references,autoReferenced:false}))
  const cases=[]
  const revision=(label,mode='partial')=>cases.push({label,sha:commit(label),mode})
  const reader=root+'/Consumer/Reader.cs'
  const read='public class Reader : IValue { public int Read() => Switchboard.Earlier(); }'
  // Identical type names in separate assemblies make a wrong dependency look
  // plausible. Calls, tokens and implementations must all follow the new edge.
  for(const [provider,value] of [['One',1],['Two',2]]){
    unit(provider)
    write(root+'/'+provider+'/Library.cs',`public interface IValue { int Read(); }
public static class Switchboard { public static int Earlier() => ${value}; }`)
  }
  unit('Consumer','One')
  write(reader,read)
  unit('Stable')
  write(root+'/Stable/Unit091.cs','public class Unit091 { public int Value() => 91; }')
  const redirect=owner=>write(root+'/Redirect/Owner.asmref',JSON.stringify({reference:owner}))
  redirect('One')
  write(root+'/Redirect/Proxy.cs','public class Proxy { public int Get() => Switchboard.Earlier(); }')
  revision('Removed assembly')
  unit('Optional','One')
  write(root+'/Optional/Optional.cs','public class Optional { public int Use() => Switchboard.Earlier(); }')
  unit('Extra','Two')
  write(root+'/Extra/Extra.cs','public class Extra { public int Use() => Switchboard.Earlier(); }')
  revision('Added assembly')
  git('rm','-r',root+'/Extra')
  redirect('Two')
  revision('asmref moves unchanged source')
  redirect('One')
  unit('Consumer','Two')
  revision('asmdef reference change only')
  write(reader,read.replace('Earlier()','Earlier() + 7'))
  revision('asmdef plus source edit')
  unit('Consumer','One')
  write(reader,read)
  write('ProjectSettings/EditorBuildSettings.asset','EditorBuildSettings: {}')
  write('Packages/manifest.json','{"dependencies":{}}')
  revision('Non-compiler Unity metadata','unchanged')
  git('rm','ProjectSettings/EditorBuildSettings.asset','Packages/manifest.json')
  const primary=commit('Current Unity configuration')

  for(const test of cases){
    test.fresh=await withServer([...options,'--ref',test.sha,'--no-cache'],async server=>{
      const full=await server.ready()
      assert.equal(full.stats.incremental.mode,'full')
      assert.equal(full.stats.progress.errors,0,test.label)
      return capture(server,full)
    })
  }
  for(const state of ['saved','hit']){
    await withServer([...options,'--ref','develop'],async server=>{
      const main=await server.ready()
      assert.equal(main.sha,primary)
      const original=await capture(server,main)
      for(const {sha,label,mode,fresh} of cases){
        await server.open(main,sha)
        const review=await server.ready(sha)
        const {cache,incremental}=review.stats
        assert.equal(review.stats.unityHealth.source,'bee')
        assert.equal(review.stats.fullReason,null,label)
        assert(review.stats.changes.changedConfigPaths>0,label)
        assert.equal(review.stats.timings.sourceFiles,state==='hit'||label==='Non-compiler Unity metadata'?0:
          label==='Added assembly'||label==='asmdef plus source edit'?1:0,label)
        const expected=mode==='unchanged'?'reused':state
        assert.equal(cache.state,expected,label)
        assert.equal(cache.baseSha,primary,label)
        assert.equal(incremental.mode,expected==='hit'?'hit':mode,label)
        assert(incremental.reused>0,label+' should reuse the independent assembly')
        assert.deepEqual(await capture(server,review),fresh,label+' differs from the full graph')
        assert.deepEqual(await capture(server,main),original,label+' mutated develop')
        console.log('PASS: '+label+' ('+expected+', '+incremental.rebuilt+' rebuilt, '+incremental.reused+' reused)')
      }
    })
  }
}

function exerciseBudget(recentlyRead){
  const root=join(workspace,'budget')
  const deltas=join(root,'review-deltas')
  const old=new Date('2000-01-01T00:00:00Z')
  const entry=(directory,name,size=8,accessed=old)=>{
    const path=join(directory,name)
    mkdirSync(directory,{recursive:true})
    writeFileSync(path,Buffer.alloc(size))
    utimesSync(path,accessed,old)
    return path
  }
  const profile=number=>join(deltas,String(number).repeat(64))
  const name=number=>String(number).repeat(40)+'.delta'
  const leastRecent=entry(profile(1),name(1))
  const hit=entry(profile(1),name(2),8,recentlyRead)
  const otherProfile=entry(profile(2),name(3),8,new Date('2010-01-01T00:00:00Z'))
  const oversized=entry(profile(2),name(4),24,new Date())
  const branch=entry(join(root,'snapshots','1'.repeat(64)),'1'.repeat(40)+'.atlas',32)
  const unrelated=entry(profile(1),'manual.delta',32)
  const invalidProfile=entry(join(deltas,'unmanaged'),name(3),32)
  const outside=entry(join(workspace,'elsewhere'),name(3),32)
  symlinkSync(dirname(outside),profile(3),process.platform==='win32'?'junction':'dir')
  const link=join(profile(1),name(5))
  try{symlinkSync(outside,link,'file')}
  catch(error){if(process.platform!=='win32' || error.code!=='EPERM')throw error}
  const hasLink=existsSync(link)

  // Exercise the real eviction policy with 16 bytes instead of allocating a 5 GB fixture.
  const source=join(workspace,'TrimDeltas.cs')
  writeFileSync(source,`using System.Reflection;
var store = Assembly.LoadFrom(args[0]).GetType("SnapshotStore")!;
store.GetMethod("TrimReviewDeltas", BindingFlags.NonPublic | BindingFlags.Static)!
    .Invoke(null, new object[] { args[1], 16L });`)
  const project=join(workspace,'TrimDeltas.csproj')
  const nuget=join(workspace,'NuGet.Config')
  const out=join(workspace,'trim-bin')
  writeFileSync(project,'<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>')
  writeFileSync(nuget,'<configuration><packageSources><clear /></packageSources></configuration>')
  execFileSync('dotnet',['build',project,'-o',out,'--configfile',nuget],{timeout:30000})
  execFileSync('dotnet',[join(out,'TrimDeltas.dll'),dll,deltas],{timeout:10000})

  assert(!existsSync(oversized),'An entry above the entire budget should be removed first')
  assert(!existsSync(leastRecent),'The least recently used delta should be removed across profiles')
  for(const file of [hit,otherProfile,branch,unrelated,invalidProfile,outside])assert(existsSync(file),file)
  assert(existsSync(join(profile(3),name(3))),'The linked profile should be untouched')
  if(hasLink)assert(existsSync(link),'The linked entry should be untouched')
  console.log('PASS: review delta byte budget, cross-profile LRU, and excluded files')
}

try{
  const {earlier,primary,variants}=fixture()
  const before=await readReview(primary,earlier,'saved',process.argv[3]?resolve(process.argv[3]):dll)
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
  const old=new Date('2000-01-01T00:00:00Z')
  utimesSync(delta,old,old)
  assert.deepEqual(await readReview(primary,earlier,'hit'),before,'Restored revision differs from its initial index')
  assert(statSync(delta).atimeMs>old.getTime(),'A cache hit should refresh the last access time')
  await withServer([],async server=>{
    const main=await server.ready()
    for(const revision of variants){
      await server.open(main,revision)
      assert.equal((await server.ready(revision)).stats.cache.state,'saved')
    }
  })
  assert.equal(cacheFiles('.delta').length,5,'Retain all review deltas within the disk budget')
  exerciseBudget(statSync(delta).atime)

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

  // Only one assembly is rebuilt. A new local shifts IDs in borrowed code,
  // an unchanged consumer calls a moved implementation, and a retained target
  // gains/loses an incoming edge. Cover all three cases on disk and in memory.
  write('Assets/Contract/Contract.asmdef',JSON.stringify({name:'Contract',references:[],autoReferenced:false}))
  write('Assets/Contract/IRead.cs',`namespace DeltaFixture;
public interface IRead { int Read(); }
public static class Library { public static int A() => 1; public static int B() => 2; }`)
  write('Assets/AFeature/AFeature.asmdef',JSON.stringify({name:'AFeature',references:['Contract'],autoReferenced:false}))
  write('Assets/BConsumers/BConsumers.asmdef',JSON.stringify({name:'BConsumers',references:['Contract','AFeature'],autoReferenced:false}))
  const worker='Assets/AFeature/Worker.cs'
  write(worker,`namespace DeltaFixture;
public sealed class Worker : IRead {
    public int Read() { int local = Library.A(); return local; }
}`)
  write('Assets/BConsumers/WorkerUse.cs',`namespace DeltaFixture;
public class WorkerUse {
    public int Execute(Worker value) => value.Read() + Library.A();
    public int Other(IRead value) => value.Read();
}`)
  const moved=commit('Worker calls A')
  write(worker,`namespace DeltaFixture;
public sealed class Worker : IRead {

    public int Read() { return Library.B(); }
}`)
  const head=commit('Worker now calls B')
  const freshGraph=await withServer(['--ref',moved,'--no-cache'],async server=>capture(server,await server.ready()))
  for(const expected of ['saved','hit']){
    await withServer([],async server=>{
      const main=await server.ready()
      assert.equal(main.sha,head)
      const original=await capture(server,main)
      await server.open(main,moved)
      const revision=await server.ready(moved)
      assert.equal(revision.stats.cache.state,expected)
      assert.equal(revision.stats.overlay,true)
      assert.equal(revision.stats.timings.sourceFiles,expected==='saved'?1:0)
      assert.equal(revision.stats.timings.otherObjects,0)
      if(expected==='saved')assert.equal(revision.stats.incremental.rebuilt,1)
      const overlay=await capture(server,revision)
      assert.deepEqual(overlay,freshGraph,'Overlay differs from a fresh full index')
      assert.deepEqual(await capture(server,main),original,'Review mutated develop')
      console.log('PASS: '+expected+' overlay vs full, '+overlay.files.length+' files, '+overlay.symbols.length+
        ' symbols, '+overlay.references+' usages, '+overlay.symbols.reduce((n,s)=>n+s.calls.length,0)+' calls, '+
        overlay.symbols.reduce((n,s)=>n+s.implementations.length,0)+' implementations, unchanged develop')
    })
  }
  await checkReviewConfiguration()
}finally{
  rmSync(workspace,{recursive:true,force:true,maxRetries:3})
}
