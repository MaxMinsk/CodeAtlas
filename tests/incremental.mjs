// Run dotnet build -c Release, then node tests/incremental.mjs [path/to/CodeAtlas.dll].
import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {once} from 'node:events'
import {mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs'
import {createServer} from 'node:net'
import {tmpdir} from 'node:os'
import {dirname,join} from 'node:path'
import {setTimeout as pause} from 'node:timers/promises'

const workspace=mkdtempSync(join(tmpdir(),'CodeAtlas Incremental '))
const repo=join(workspace,'repo')
const atlas=process.argv[2]??'bin/Release/net10.0/CodeAtlas.dll'
mkdirSync(repo)
const git=(...args)=>execFileSync('git',args,{cwd:repo,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim()

function write(path,content){
  const file=join(repo,path)
  mkdirSync(dirname(file),{recursive:true})
  writeFileSync(file,typeof content==='string' ? content : JSON.stringify(content))
}

function commit(message){
  git('add','-A')
  git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','--no-gpg-sign','-qm',message)
  return git('rev-parse','HEAD')
}

function asmdef(name,references=[]){
  write('Assets/'+name+'/'+name+'.asmdef',{name,references,autoReferenced:false})
}

async function withServer(args,run){
  const probe=createServer().listen(0,'127.0.0.1')
  await once(probe,'listening')
  const port=String(probe.address().port)
  const closed=once(probe,'close')
  probe.close()
  await closed
  const child=spawn('dotnet',[atlas,'--repo',repo,'--unity','--max-kib','2',
    '--port',port,'--cache-dir',join(workspace,'cache'),...args],{windowsHide:true})
  let log='', spawnError
  const exited=new Promise(resolve=>child.once('close',resolve))
  child.on('error',error=>{spawnError=error})
  for(const stream of [child.stdout,child.stderr]) stream.on('data',chunk=>{log+=chunk})
  const base='http://127.0.0.1:'+port+'/api/'
  async function get(route,query={}){
    const response=await fetch(base+route+'?'+new URLSearchParams(query),{signal:AbortSignal.timeout(5000)})
    assert.equal(response.status,200,route)
    return response.json()
  }
  async function ready(sha){
    for(let attempt=0;attempt<300;attempt++){
      if(spawnError) throw spawnError
      if(child.exitCode!==null || child.signalCode!==null) throw new Error('Server exited')
      let status
      try{status=await get('status',{details:true})}
      catch(error){
        if(error.cause?.code!=='ECONNREFUSED') throw error
      }
      if(status){
        assert(!status.stats.error,status.stats.error)
        if(status.ready && status.sha===sha && !status.stats.busy) return status
      }
      await pause(100)
    }
    throw new Error('Timed out waiting for '+sha)
  }
  try{
    return await run({get,ready})
  }catch(error){
    error.message+='\nServer log:\n'+log
    throw error
  }finally{
    if(child.exitCode===null && child.signalCode===null && !spawnError) child.kill()
    await exited
  }
}

const sorted=entries=>[...entries].sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)))

async function capture(server,status){
  const {sha,stats}=status
  const get=(route,query={})=>server.get(route,{sha,...query})
  const paths=[...status.files].sort()
  const files=await Promise.all(paths.map(path=>get('file',{path})))
  const assemblies=await get('assemblies')
  const queries=[['Worker','symbols'],['.cs','files'],['SharedValue','text'],
    ['Bonus','all'],['Obsolete','all'],['AddedHelper','all']]
  const search=await Promise.all(queries.map(async ([q,scope])=>({q,scope,hits:await get('search',{q,scope})})))

  const ids=new Set()
  function collectIds(value){
    if(value===null || typeof value!=='object') return
    if(typeof value.id==='number') ids.add(value.id)
    for(const field of Object.values(value)) collectIds(field)
  }
  collectIds(files)
  collectIds(search)
  const symbols=new Map()
  for(const id of ids){
    const entry=await get('symbol/'+id)
    symbols.set(id,entry)
    collectIds(entry)
  }
  const keys=new Map()
  for(const [id,{declaration,signature}] of symbols){
    const {file,line,column,kind}=declaration
    keys.set(id,JSON.stringify([file,line,column,kind,signature]))
  }
  assert.equal(new Set(keys.values()).size,keys.size,'Fixture declarations must have distinct identities')
  function normalize(value){
    if(value===null || typeof value!=='object') return value
    if(Array.isArray(value)) return value.map(normalize)
    return Object.fromEntries(Object.entries(value).map(([key,field])=>
      [key,key==='id' && typeof field==='number' ? keys.get(field) : normalize(field)]))
  }
  return {
    assemblies,
    files:files.map(file=>({...normalize(file),members:sorted(normalize(file.members))})),
    symbols:sorted([...symbols.values()].map(entry=>({
      ...normalize(entry),
      usages:sorted(normalize(entry.usages)),
      implementations:sorted(normalize(entry.implementations)),
      calls:sorted(normalize(entry.calls))
    }))),
    search:search.map(result=>({...result,hits:sorted(normalize(result.hits))})),
    diagnostics:stats.diagnostics.map(group=>({...group,examples:sorted(group.examples)})),
    errors:stats.progress.errors,
    skipped:stats.progress.skipped,
    references:stats.references
  }
}

function expectIncremental(status,mode,rebuilt,reused){
  assert(status.stats.incremental,'Expected incremental build metrics')
  const actual=status.stats.incremental
  assert.deepEqual({mode:actual.mode,rebuilt:actual.rebuilt,reused:actual.reused},{mode,rebuilt,reused})
}

let latest
async function compare(server,label,sha,mode,rebuilt,reused){
  const started=performance.now()
  const status=await server.ready(sha)
  const elapsed=performance.now()-started
  expectIncremental(status,mode,rebuilt,reused)
  const watched=await capture(server,status)
  await withServer(['--ref',sha,'--no-cache'],async fresh=>{
    const baseline=await fresh.ready(sha)
    assert.equal(baseline.stats.cache.state,'disabled')
    assert.deepEqual(watched,await capture(fresh,baseline),label+' differs from a fresh index')
  })
  latest={sha,snapshot:watched}
  console.log('PASS '+label+' ('+mode+', '+rebuilt+' rebuilt, '+reused+' reused, '+Math.round(elapsed)+' ms to ready)')
  return watched
}

try{
  git('init','-b','develop')
  asmdef('Shared')
  asmdef('Feature',['Shared'])
  asmdef('Leaf',['Feature','Shared'])
  asmdef('Independent')
  const sharedPath='Assets/Shared/Shared.cs'
  const workerPath='Assets/Feature/Worker.cs'
  write(sharedPath,`
public interface IWorker { int Run(); }
public static class SharedValue {
    public const int Offset = 3;
    public static int Number(int seed = 1) => Calculate(seed);
    private static int Calculate(int value) => value + 41;
}
`)
  write(workerPath,'public class Worker : IWorker { public int Run() => SharedValue.Number() + SharedValue.Offset; }')
  write('Assets/Feature/Obsolete.cs','public class Obsolete { public static int One() => 1; }')
  write('Assets/Leaf/Consumer.cs','public class Consumer { public int Use() => new Worker().Run(); }')
  write('Assets/Independent/Unrelated.cs','public class Unrelated { public int Other() => 9; }')
  const largePath='Assets/Feature/Large.cs'
  const lfsPath='Assets/Shared/Lfs.cs'
  const oversized='// Oversized source file\n'.repeat(150)
  write(largePath,oversized)
  write(lfsPath,'version https://git-lfs.github.com/spec/v1\noid sha256:'+'0'.repeat(64)+'\nsize 9999\n')
  const initialSha=commit('initial graph')

  await withServer(['--watch','1'],async watch=>{
    const first=await compare(watch,'initial graph',initialSha,'full',4,0)
    assert.equal(first.diagnostics.length,0)
    assert.equal(first.skipped,2)
    assert(!first.files.some(file=>[largePath,lfsPath].includes(file.path)))
    assert(first.symbols.some(s=>s.name==='Run' && s.implementations.length===1))
    assert(first.symbols.some(s=>s.name==='Use' && s.calls.length>0))
    assert(first.symbols.some(s=>s.name==='Number' && s.usages.length>0))
    assert(first.search.find(s=>s.q==='Worker').hits.length>0)

    write('README.md','# Documentation only')
    const docs=await compare(watch,'documentation change',commit('documentation'),'unchanged',0,4)
    assert.deepEqual(docs,first)
    assert.equal((await watch.ready(latest.sha)).stats.cache.state,'reused')

    const editWorker=async (label,body,reused)=>{
      write(workerPath,'public class Worker : IWorker { public int Run() '+body+' }')
      const result=await compare(watch,label,commit(label),'partial',1,3)
      assert.equal((await watch.ready(latest.sha)).stats.incremental.reusedFilesInAssembly,reused)
      return result
    }
    const local=await editWorker('method calls a sibling','{ var n = Obsolete.One(); return n; }',1)
    assert(local.symbols.some(s=>s.name==='One' && s.usages.some(hit=>hit.file===workerPath)))
    const broken=await editWorker('body introduces a diagnostic','=> UnknownName();',1)
    assert(broken.diagnostics.some(group=>group.code==='CS0103'))
    assert(!broken.symbols.some(s=>s.name==='One' && s.usages.some(hit=>hit.file===workerPath)))
    const repaired=await editWorker('recheck assembly after a diagnostic','=> SharedValue.Number() + SharedValue.Offset;',0)
    assert.deepEqual(repaired,first)

    // The consumer still calls Worker.Run even though both its file and
    // another assembly changed. A declaration edit disables file reuse.
    const unrelated='Assets/Independent/Unrelated.cs'
    write(workerPath,'public class Worker : IWorker { public int Run() { var x = Obsolete.One(); return x; } }')
    write(unrelated,'public class Unrelated { public int Other() => 8; }')
    await compare(watch,'two method edits',commit('two bodies'),'partial',2,2)
    const batch=(await watch.ready(latest.sha)).stats.incremental
    assert.equal(batch.reusedFilesInAssembly,1)
    assert.equal(batch.apiReused,1)
    write(workerPath,'public class Worker : IWorker { public int Run() => SharedValue.Number() + SharedValue.Offset; }')
    write(unrelated,'public class Unrelated { public int Other() => 9; public int Added() => 12; }')
    await compare(watch,'mixed declaration and body edits',commit('mixed edit'),'partial',2,2)
    assert.equal((await watch.ready(latest.sha)).stats.incremental.reusedFilesInAssembly,0)
    write(unrelated,'public class Unrelated { public int Other() => 9; }')
    assert.deepEqual(await compare(watch,'remove added member',commit('undo extra member'),'partial',1,3),first)

    write('Assets/Leaf/Consumer.cs','public class Consumer { public int Use() => ((IWorker)new Worker()).Run() + SharedValue.Bonus(); }')
    const leaf=await compare(watch,'leaf code change',commit('leaf code'),'partial',1,3)
    assert(leaf.diagnostics.some(group=>group.code==='CS0117'))
    assert.equal(leaf.skipped,2)

    write('Assets/Independent/Unrelated.cs','public class Unrelated { public int Other() => 10; }')
    const other=await compare(watch,'retain errors in unaffected assembly',commit('independent edit'),'partial',1,3)
    assert.deepEqual(other.diagnostics,leaf.diagnostics)

    write(sharedPath,`
public interface IWorker { int Run(); }
public static class SharedValue {
    public const int Offset = 3;
    public static int Number(int seed = 1) => Calculate(seed);
    private static int Calculate(int value) => value + 41;
    public static int Bonus() => 7;
}
`)
    const shared=await compare(watch,'shared dependency change',commit('shared dependency'),'partial',3,1)
    assert.equal(shared.diagnostics.length,0)
    assert(shared.symbols.find(s=>s.name==='Bonus').usages.some(hit=>hit.file==='Assets/Leaf/Consumer.cs'))

    const implementationSource=`

public interface IWorker { int Run(); }

public static class SharedValue {
    public const int Offset = 3;

    public static int Number(int seed = 1) {
        int adjustment = seed * 2;
        return Calculate(adjustment) + 1;
    }

    private static int Calculate(int value) {
        int shifted = value + 40;
        int doubled = shifted * 2;
        return doubled;
    }

    public static int Bonus() => 7;
}
`
    write(sharedPath,implementationSource)
    const implementation=await compare(watch,'shared implementation change',commit('shared implementation'),'partial',1,3)
    const sharedSymbol=(snapshot,name)=>snapshot.symbols.find(symbol=>symbol.name===name && symbol.declaration.file===sharedPath)
    const number=sharedSymbol(implementation,'Number')
    assert.notEqual(number.declaration.line,sharedSymbol(shared,'Number').declaration.line)
    const worker=implementation.symbols.find(symbol=>symbol.name==='Run' && symbol.declaration.file===workerPath)
    assert(worker.calls.some(call=>call.id===number.id),'The reused caller must target the rebuilt declaration')
    assert(number.usages.some(hit=>hit.file===workerPath),'The rebuilt declaration must retain usages in reused assemblies')
    assert(number.calls.some(call=>call.id===sharedSymbol(implementation,'Calculate').id))
    const locals=snapshot=>snapshot.symbols.filter(symbol=>symbol.kind==='Local' && symbol.declaration.file===sharedPath)
    assert.equal(locals(implementation).length,locals(shared).length+3)
    assert.equal(implementation.diagnostics.length,0)

    assert.equal((await watch.ready(latest.sha)).stats.incremental.apiReused,2)
    const sealedSource=implementationSource+'\npublic sealed class Camera : IWorker { public int Run() => 0; }'
    write(sharedPath,sealedSource)
    await compare(watch,'new sealed type',commit('sealed type'),'partial',3,1)
    write(sharedPath,sealedSource.replace('public int Run()', 'int Clamp(int n) => n + 2; public int Run()'))
    const helper=await compare(watch,'implicit private helper in sealed class',commit('add private helper'),'partial',1,3)
    assert(sharedSymbol(helper,'Clamp'))
    write(sharedPath,sealedSource)
    await compare(watch,'remove private helper',commit('remove private helper'),'partial',1,3)
    write(sharedPath,implementationSource)
    await compare(watch,'removed public type',commit('remove sealed type'),'partial',3,1)
    const signatureSource=implementationSource.replace('Number(int seed = 1)','Number(long seed = 1)')
      .replace('int adjustment = seed * 2;','int adjustment = (int)seed * 2;')
    write(sharedPath,signatureSource)
    const signature=await compare(watch,'shared signature change',commit('shared signature'),'partial',3,1)
    assert.match(sharedSymbol(signature,'Number').signature,/long seed/)
    assert.equal(signature.diagnostics.length,0)

    write(sharedPath,signatureSource.replace('Offset = 3','Offset = 19'))
    const constant=await compare(watch,'shared constant value change',commit('shared constant'),'partial',3,1)
    assert(sharedSymbol(constant,'Offset').usages.some(hit=>hit.file===workerPath))
    assert(constant.files.find(file=>file.path===sharedPath).lines.some(line=>line.includes('Offset = 19')))
    assert.equal(constant.diagnostics.length,0)

    git('mv','Assets/Feature/Worker.cs','Assets/Feature/MovedWorker.cs')
    git('rm','Assets/Feature/Obsolete.cs')
    write('Assets/Feature/AddedHelper.cs','public class AddedHelper { public int Value() => SharedValue.Bonus(); }')
    const moved=await compare(watch,'rename, delete and add source files',commit('feature files'),'partial',2,2)
    assert(moved.files.some(file=>file.path==='Assets/Feature/MovedWorker.cs'))
    assert(moved.files.some(file=>file.path==='Assets/Feature/AddedHelper.cs'))
    assert(!moved.files.some(file=>/\/(Worker|Obsolete)\.cs$/.test(file.path)))

    write(largePath,oversized+'// Changed while over the limit\n')
    write('Assets/Shared/Binary.cs','\0binary')
    const addedSkip=await compare(watch,'modify and add skipped sources',commit('skipped changes'),'unchanged',0,4)
    assert.deepEqual(addedSkip,{...moved,skipped:3})

    git('rm',lfsPath)
    const removedSkip=await compare(watch,'delete skipped source',commit('remove LFS pointer'),'unchanged',0,4)
    assert.deepEqual(removedSkip,{...moved,skipped:2})

    write(largePath,'public class ShrunkFile { public int Value() => SharedValue.Number(); }')
    const shrunk=await compare(watch,'source shrinks below size limit',commit('shrink oversized source'),'partial',2,2)
    assert.equal(shrunk.skipped,1)
    assert(shrunk.symbols.some(symbol=>symbol.name==='ShrunkFile'))

    write(largePath,oversized)
    const grown=await compare(watch,'source grows beyond size limit',commit('grow oversized source'),'partial',2,2)
    assert.deepEqual(grown,removedSkip)

    write(unrelated,oversized)
    const deactivated=await compare(watch,'last source in an assembly exceeds the limit',commit('deactivate assembly'),'full',3,0)
    assert.equal(deactivated.skipped,3)
    assert(!deactivated.assemblies.assemblies.some(assembly=>assembly.name==='Independent'))

    write(unrelated,'public class Unrelated { public int Other() => 10; }')
    const activated=await compare(watch,'first source in an assembly drops below the limit',commit('reactivate assembly'),'full',4,0)
    assert.deepEqual(activated,grown)

    write('Assets/Independent/Independent.asmdef',{name:'RenamedIndependent',autoReferenced:false})
    const graph=await compare(watch,'asmdef change',commit('rename independent assembly'),'full',4,0)
    assert.equal(graph.files.find(file=>file.path==='Assets/Independent/Unrelated.cs').assembly,'RenamedIndependent')
  })

  await withServer([],async server=>{
    const status=await server.ready(latest.sha)
    assert.equal(status.stats.cache.state,'hit')
    assert.equal(status.stats.incremental.mode,'hit')
    assert.equal(status.stats.incremental.rebuilt,0)
    assert(Number.isInteger(status.stats.incremental.reused))
    assert.deepEqual(await capture(server,status),latest.snapshot)
  })
  write('Assets/Leaf/Consumer.cs','public class Consumer { public int Use() => SharedValue.Number(); }')
  const restart=commit('edit while server stopped')
  await withServer([],async server=>{
    await compare(server,'incremental from disk',restart,'partial',1,3)
  })
  console.log('PASS incremental snapshots match fresh indexes and survive a cache restart')
}finally{
  rmSync(workspace,{recursive:true,force:true})
}
