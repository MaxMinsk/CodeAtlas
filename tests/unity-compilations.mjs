// Run node tests/unity-compilations.mjs [path/to/CodeAtlas.dll].
import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {mkdirSync,mkdtempSync,rmSync,utimesSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname,join,resolve} from 'node:path'
import {setTimeout as pause} from 'node:timers/promises'

const dll=resolve(process.argv[2]??'bin/Release/net10.0/CodeAtlas.dll')
const runtimes=execFileSync('dotnet',['--list-runtimes'],{encoding:'utf8'})
const [,version,location]=[...runtimes.matchAll(/^Microsoft\.NETCore\.App (10\.\S+) \[(.+)\]\r?$/gm)].at(-1)
const core=join(location,version,'System.Private.CoreLib.dll')
const root=mkdtempSync(join(tmpdir(),'CodeAtlas compiler cache '))
const repo=join(root,'repo'),bee=join(root,'Bee'),cache=join(root,'cache')
const git=(...args)=>execFileSync('git',args,{cwd:repo,encoding:'utf8',stdio:'pipe'}).trim()
function write(path,text){
  mkdirSync(dirname(path),{recursive:true})
  writeFileSync(path,text)
}
function profile(name,define=''){
  write(join(bee,'Library/Bee/artifacts/oneEDbg.dag',name+'.rsp'),
    '-define:UNITY_EDITOR'+define+'\n-r:"'+core+'"\n')
}
function revision(i){
  write(join(repo,'Assets/Consumer/Use.cs'),
    'public class Use : IRun { public int Run() => Main.Read() + '+i+'; }\n')
  git('add','-A')
  git('-c','user.name=Fixture','-c','user.email=test@example.invalid','commit','--no-gpg-sign','-qm','change '+i)
  return git('rev-parse','HEAD')
}
async function session(run){
  const proc=spawn('dotnet',[dll,'--desktop','--repo',repo,'--offline','--ref','develop',
    '--unity-refs',bee,'--cache-dir',cache],{windowsHide:true})
  const closed=new Promise(done=>proc.once('close',done))
  let log='',address
  for(const stream of [proc.stdout,proc.stderr])stream.on('data',s=>log+=s)
  const api=async (route,params={},serverId)=>{
    const response=await fetch(address+'/api/'+route+'?'+new URLSearchParams(params),serverId?{
      method:'POST',body:'{}',headers:{Origin:address,'Content-Type':'application/json','X-CodeAtlas-Session':serverId}
    }:{})
    const text=await response.text()
    assert.equal(response.status,200,text.slice(0,500))
    return JSON.parse(text)
  }
  const wait=async predicate=>{
    for(let i=0;i<600;i++){
      const result=await predicate()
      if(result)return result
      assert.equal(proc.exitCode,null,log)
      await pause(50)
    }
    throw Error('Timed out: '+log)
  }
  const ready=revision=>wait(async()=>{
    const status=await api('status',revision?{revision}:{})
    assert(!status.stats.error,status.stats.error)
    return status.ready&&status
  })
  try{
    address=await wait(()=>/CODEATLAS_READY (http:\/\/127\.0\.0\.1:\d+)/.exec(log)?.[1])
    const branch=await ready()
    async function check(id,extra=false){
      await api('revision',{sha:branch.sha,id},branch.stats.serverId)
      const {sha,stats}=await ready(id)
      assert.equal(sha,id)
      assert.equal(stats.progress.errors,1,'retain error from cached dependency')
      const method=async path=>{
        const data=await api('file',{sha,path:'Assets/'+path+'.cs'})
        return api('symbol/'+data.members.find(m=>m.declaration.kind==='Method').declaration.id,{sha})
      }
      const contract=await method('Base/IRun')
      const caller=await method('Consumer/Use')
      const callee=await method('Main/Main')
      assert.equal(contract.implementations[0].id,caller.declaration.id)
      assert.equal(caller.calls[0].id,callee.declaration.id)
      assert.equal(callee.usages[0].file,caller.declaration.file)
      assert.equal(callee.declaration.line,extra?4:6)
      return stats
    }
    await run(branch.stats,check)
  }finally{
    proc.stdin.end()
    if(!await Promise.race([closed.then(()=>true),pause(2000,false,{ref:false})]))proc.kill()
    await closed
  }
}

try{
  mkdirSync(repo)
  git('init','-q','-b','develop')
  for(const [name,references] of [['Base',[]],['Main',['Base']],['Consumer',['Base','Main']]]){
    profile(name)
    write(join(repo,'Assets',name,name+'.asmdef'),JSON.stringify({name,references,autoReferenced:false}))
  }
  const contractPath=join(repo,'Assets/Base/IRun.cs')
  const contractSource='public interface IRun { int Run(); }\nclass Broken { Missing value; }\n'
  write(contractPath,contractSource)
  write(join(repo,'Assets/Main/Main.cs'),[
    'public static class Main','{','#if EXTRA',' public static int Read()=> 42;','#else',
    ' public static int Read()=> 7;','#endif','}'
  ].join('\n'))
  const config=revision(9)
  write(join(repo,'Assets/Consumer/Consumer.asmdef'),JSON.stringify({name:'Consumer',references:['Base','Main']}))
  profile('Main',';OTHER')
  write(contractPath,contractSource+'public class AddedType {}\n')
  const all=revision(8)
  write(contractPath,contractSource)
  const ids=Array.from({length:6},(_,i)=>revision(i))
  await session(async (branch,check)=>{
    assert.equal(branch.cache.state,'saved')
    const result=await check(ids[0])
    assert.equal(result.incremental.mode,'partial')
    assert.equal(result.unity.cachedConfig,true)
    assert.equal(result.unity.cachedProfile,true)
    assert.equal(result.unity.cachedAssemblies,2)
    assert.equal(result.unity.cachedFiles,2)
    assert.equal((await check(config)).unity.cachedConfig,false)
    // The API edit invalidates all consumers after reading both changes.
    // A full rebuild should neither reread them nor fetch unchanged Main.cs.
    const rebuilt=await check(all)
    assert.equal(rebuilt.fullReason,'allAssembliesAffected')
    assert.equal(rebuilt.incremental.rebuilt,3)
    assert.equal(rebuilt.timings.sourceFiles,2)
  })
  await session(async (branch,check)=>{
    assert.equal(branch.cache.state,'hit')
    assert.equal((await check(ids[0])).cache.state,'hit')
    assert.equal((await check(ids[1])).unity.cachedAssemblies,0)
    assert.equal((await check(ids[2])).unity.cachedAssemblies,2)
    profile('Main',';EXTRA')
    // Same number of files and same file size, even on coarse file systems.
    utimesSync(join(bee,'Library/Bee/artifacts/oneEDbg.dag/Main.rsp'),1000000000,1000000000)
    const changed=await check(ids[3],true)
    assert.equal(changed.incremental.mode,'full')
    assert.equal(changed.fullReason,'profileChanged')
    assert.equal(changed.timings.sourceFiles,1)
    assert.equal(changed.unity.cachedProfile,false)
    assert.equal(changed.unity.cachedAssemblies,0)
  })
  console.log('PASS: cached Roslyn graph, errors, incoming and outgoing links, disk warmup and Bee invalidation')
}finally{
  rmSync(root,{recursive:true,force:true,maxRetries:3})
}
