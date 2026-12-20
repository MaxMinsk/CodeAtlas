// node tests/unity-plugins.mjs [path/to/CodeAtlas.dll]. No Unity, Library or network required.
import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {once} from 'node:events'
import {copyFileSync,mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {createServer} from 'node:net'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {setTimeout as pause} from 'node:timers/promises'

const dll=resolve(process.argv[2]??'bin/Release/net10.0/CodeAtlas.dll')
const root=mkdtempSync(join(tmpdir(),'CodeAtlas Git DLL '))
const repo=join(root,'repo'),plugin='Assets/Plugins/MathKit.dll'
const git=(...args)=>execFileSync('git',args,{cwd:repo,encoding:'utf8',stdio:'pipe'}).trim()
function revision(explicit,enabled){
  writeFileSync(join(repo,plugin+'.meta'),`PluginImporter:
  isExplicitlyReferenced: ${explicit}
  platformData:
  - first:
      Any:
    second:
      enabled: ${enabled}
  - first:
      Editor: Editor
    second:
      enabled: 0
`)
  git('add','-f','Assets')
  git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','--no-gpg-sign','-qm','Import settings')
  return git('rev-parse','HEAD')
}
async function check(sha,expected,state){
  const probe=createServer().listen(0,'127.0.0.1')
  await once(probe,'listening')
  const {port}=probe.address()
  await new Promise(done=>probe.close(done))
  const child=spawn('dotnet',[dll,'--repo',repo,'--ref',sha,'--unity','--offline',
    '--cache-dir',join(root,'cache'),'--port',String(port)],{windowsHide:true})
  const closed=once(child,'close')
  let log=''
  for(const stream of [child.stdout,child.stderr])stream.on('data',chunk=>log+=chunk)
  async function get(route,query={}){
    const response=await fetch('http://127.0.0.1:'+port+'/api/'+route+'?'+new URLSearchParams(query),{signal:AbortSignal.timeout(5000)})
    assert.equal(response.status,200,route)
    return response.json()
  }
  try{
    for(let i=0;i<500;i++){
      await pause(65)
      if(child.exitCode!==null)throw Error(log)
      let status
      try{ status=await get('status') }catch(error){ if(error.cause?.code==='ECONNREFUSED')continue;throw error }
      assert(!status.stats.error,log)
      if(!status.ready)continue
      assert.equal(status.sha,sha)
      assert.equal(status.stats.cache.state,state)
      for(const name of ['Auto','Explicit','Isolated']){
        const path='Assets/'+name+'/Reader.cs'
        const file=await get('file',{sha,path})
        const resolved=file.hints.some(h=>h.signature?.includes('Calculate(')&&h.type==='int')
        assert.equal(resolved,expected.includes(name),name+' references MathKit at '+sha+'\n'+log)
      }
      assert.equal(status.stats.progress.errors,3-expected.length,log)
      return
    }
    throw Error(log)
  }finally{ child.kill(); await closed }
}
try{
  // The plugin has no package dependencies and is built outside the Git snapshot.
  writeFileSync(join(root,'NuGet.Config'),'<configuration><packageSources><clear/></packageSources></configuration>')
  writeFileSync(join(root,'MathKit.csproj'),'<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>')
  writeFileSync(join(root,'MathKit.cs'),'public static class MathKit { public static int Calculate() => 42; }')
  execFileSync('dotnet',['build','MathKit.csproj','-c','Release'],{cwd:root,stdio:'pipe'})
  mkdirSync(join(repo,'Assets/Plugins'),{recursive:true})
  git('init','-q','-b','develop')
  copyFileSync(join(root,'bin/Release/net10.0/MathKit.dll'),join(repo,plugin))
  writeFileSync(join(repo,'Assets/Plugins/Invalid.dll'),'MZ invalid')
  writeFileSync(join(repo,'Assets/Plugins/Lfs.dll'),'version https://git-lfs.github.com/spec/v1\n')
  for(const name of ['Auto','Explicit','Isolated']){
    const dir=join(repo,'Assets',name)
    mkdirSync(dir)
    writeFileSync(join(dir,name+'.asmdef'),JSON.stringify({name,overrideReferences:name!=='Auto',
      precompiledReferences:name==='Explicit'?['MathKit.dll']:[]}))
    writeFileSync(join(dir,'Reader.cs'),'class Reader { static int Read() => MathKit.Calculate(); }')
  }
  const auto=revision(0,1),manual=revision(1,1),off=revision(0,0)
  writeFileSync(join(repo,plugin),'Broken working copy')
  await check(auto,['Auto','Explicit'],'saved')
  await check(manual,['Explicit'],'saved')
  await check(off,[],'saved')
  await check(manual,['Explicit'],'hit')
  console.log('PASS Git DLL visibility, explicit references, Editor exclusion, revision isolation and disk cache')
}finally{rmSync(root,{recursive:true,force:true,maxRetries:3})}
