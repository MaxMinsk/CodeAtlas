// Run after dotnet build -c Release. No Unity install or game checkout required.
import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {once} from 'node:events'
import {copyFileSync,mkdtempSync,mkdirSync,readFileSync,readdirSync,renameSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,dirname} from 'node:path'
import {createServer} from 'node:net'
import {setTimeout as pause} from 'node:timers/promises'

const cwd=mkdtempSync(join(tmpdir(),'CodeAtlas Unity '))
const dll=process.argv[2]??'bin/Release/net10.0/CodeAtlas.dll'
const git=(...args)=>execFileSync('git',args,{cwd,stdio:'pipe'})
function write(path,content){
  mkdirSync(dirname(join(cwd,path)),{recursive:true})
  writeFileSync(join(cwd,path),typeof content==='string'?content:JSON.stringify(content))
}
const guid='1234567890abcdef1234567890abcdef'
git('init','-b','develop')
write('game/ProjectSettings/ProjectVersion.txt','m_EditorVersion: 6000.0.0f1')
write('pkg/Base.asmdef',{name:'Contracts'})
write('pkg/Base.asmdef.meta','fileFormatVersion: 2\nguid: '+guid+'\n')
write('pkg/I.cs','public interface I { int Run(); }')
write('game/Assets/Game.asmdef',{name:'Game',references:['GUID:'+guid],autoReferenced:false})
write('game/Assets/Logic.cs','public class Logic : I { public int Run() => Extra.N(); }')
write('game/Assets/Addons/Base.asmref',{reference:'GUID:'+guid})
write('game/Assets/Addons/E.cs','public class Extra { public static int N() => 42; }\r\n\r\n')
write('game/Assets/Empty.cs','')
write('game/Assets/Editor/Dev.asmdef',{name:'Dev',references:['Game','Contracts'],includePlatforms:['Editor']})
write('game/Assets/Editor/D.cs','#if UNITY_EDITOR\npublic class D { int Go() => new Logic().Run(); }\n#endif')
write('Assets/S.cs','public class S { int Read() => Extra.N(); }')
write('Assets/Editor/Editor.cs','class Editor : S {}')
write('Tools/Other.cs','this should be text only')
git('add','.')
git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','--no-gpg-sign','-qm','initial')
write('pkg/Base.asmdef','broken working copy')

const probe=createServer().listen(0,'127.0.0.1')
await once(probe,'listening')
const port=String(probe.address().port)
probe.close()
await once(probe,'close')
async function check(state,extra=[],cycle=false,fallback=false,isolated=false){
  const proc=spawn('dotnet',[dll,'--repo',cwd,'--unity',
    '--cache-dir',join(cwd,'cache'),'--port',port,...extra],{windowsHide:true})
  let log=''
  for(const stream of [proc.stdout,proc.stderr])stream.on('data',chunk=>log+=chunk)
  const get=async route=>{
    const res=await fetch('http://127.0.0.1:'+port+'/api/'+route)
    assert.equal(res.status,200)
    return res.json()
  }
  try{
    for(let i=0;i<300;i++){
      await pause(100)
      if(proc.exitCode!==null)throw Error(log)
      let status
      try{status=await get('status')}catch(e){if(e.cause?.code==='ECONNREFUSED')continue;throw e}
      assert(!status.stats.error,status.stats.error)
      if(!status.ready)continue
      const {sha,stats}=status
      assert.equal(stats.cache.state,state)
      assert.equal(stats.progress.errors,isolated?1:0,log)
      if(isolated){
        const {stats:details}=await get('status?details=true')
        assert.equal(details.diagnostics[0].code,'CS0234')
        assert.equal(details.diagnostics[0].examples[0].file,'game/Assets/Editor/Isolated.cs')
      }
      assert.equal(stats.unity.textOnly,1)
      const {assemblies,warnings}=await get('assemblies?sha='+sha)
      if(cycle){
        assert.equal(warnings.length,1)
        assert.match(warnings[0],/cycle/i)
        assert.equal(stats.unity.warnings,1)
        assert.equal(assemblies.filter(a=>a.name.startsWith('Loop')).flatMap(a=>a.references).length,1)
      }else if(fallback)assert.deepEqual(warnings,['Assembly-CSharp-Editor uses fallback Editor settings.'])
      else assert.deepEqual(warnings,[])
      const unit=name=>assemblies.find(a=>a.name===name)
      assert.equal(unit('Contracts').files,2)
      assert.equal(unit('Contracts').lines,3,'asmref, CRLF and one trailing blank line')
      assert.equal(unit('Game').lines,unit('Game').files-1,'empty source contributes zero lines')
      assert.equal(unit('Dev').lines,unit('Dev').files+2,'conditional directives without a final newline')
      assert.equal(unit('Assembly-CSharp').lines,1)
      assert.deepEqual(unit('Game').references,['Contracts'])
      assert.deepEqual(unit('Dev').references,['Contracts','Game'])
      assert.deepEqual(unit('Assembly-CSharp').references,['Contracts'])
      assert(unit('Assembly-CSharp-Editor').references.includes('Assembly-CSharp'))
      const file=p=>get('file?sha='+sha+'&path='+p)
      const docs=await get('documents?sha='+sha)
      assert.equal(stats.progress.total,status.files.length)
      assert(status.files.every(path=>path.endsWith('.cs')))
      assert(docs.includes('pkg/Base.asmdef') && !docs.includes('pkg/Base.asmdef.meta'))
      const definition=await file(unit('Contracts').path)
      assert.equal(definition.plainText,true)
      assert.equal(JSON.parse(definition.lines.join('\n')).name,'Contracts')
      for(const scope of ['files','all']){
        const hits=await get('search?sha='+sha+'&scope='+scope+'&q=base.ASMREF')
        assert.equal(hits[0].file,'game/Assets/Addons/Base.asmref')
        assert.equal(hits[0].kind,'File')
        assert.equal(JSON.parse((await file(hits[0].file)).lines.join('\n')).reference,'GUID:'+guid)
      }
      const symbol=id=>get('symbol/'+id+'?sha='+sha)
      const method=async p=>symbol((await file(p)).members.find(m=>m.declaration.kind==='Method').declaration.id)
      const run=await method('game/Assets/Logic.cs')
      assert.equal((await method('pkg/I.cs')).implementations[0].id,run.id)
      assert.equal(run.usages[0].file,'game/Assets/Editor/D.cs')
      const caller=await file(run.usages[0].file)
      assert.equal(caller.assembly,'Dev')
      assert(caller.tokens[1].some(t=>t.id===run.id))
      const n=await symbol(run.calls[0].id)
      assert.equal(n.usages.length,2)
      assert.equal((await file(n.declaration.file)).assembly,'Contracts')
      assert.equal((await file('Tools/Other.cs')).assembly,null)
      return {assemblies,warnings}
    }
    throw Error(log)
  }finally{
    if(proc.exitCode===null){const exit=once(proc,'exit');proc.kill();await exit}
  }
}
const graph=await check('saved')
assert.deepEqual(await check('hit'),graph)

// Build a tiny trusted Bee-like profile using only the local SDK's core library.
const runs=execFileSync('dotnet',['--list-runtimes'],{encoding:'utf8'})
const [,version,root]=[...runs.matchAll(/^Microsoft\.NETCore\.App (10\.\S+) \[(.+)\]\r?$/gm)].at(-1)
const core=join(root,version,'System.Private.CoreLib.dll')
const project=join(cwd,'profile'),pack=join(cwd,'bundle')
const dag='profile/Library/Bee/artifacts/testE.dag/'
for(const {name} of graph.assemblies)
  write(dag+name+'.rsp','-define:UNITY_EDITOR\n-r:"'+core+'"\n')
const cli=[dll,'--repo',cwd]
const exportPack=()=>execFileSync('dotnet',[...cli,'--unity-refs',project,'--export-unity-refs',pack],{stdio:'pipe'})
exportPack()
assert.throws(exportPack)
const manifest=readFileSync(join(pack,'unity-references.json'),'utf8')
assert(!manifest.includes('CodeAtlas Unity '))
renameSync(project,project+'-unavailable')
const args=['--unity-refs',pack]
assert.deepEqual(await check('saved',args),graph)
assert.deepEqual(await check('hit',args),graph)
const binaries=readdirSync(pack,{recursive:true}).filter(p=>p.endsWith('.dll'))
assert.equal(binaries.length,1)
write('bundle/'+binaries[0],'corrupt')
assert.throws(()=>execFileSync('dotnet',[...cli,...args,'--benchmark'],{stdio:'pipe'}))

// A project imported without loose Editor scripts has no Editor response
// file. The new script in the Git snapshot still needs a package reference.
write('Assets/Editor/Editor.cs','class Editor : S { void Log() => System.Console.WriteLine(1); }')
// Bee can add a package to an ordinary asmdef without a matching name or
// unresolved GUID in its Git references (e.g. test assembly dependencies).
write('game/Assets/UsesPackage.cs','class UsesPackage { void Log() => System.Console.WriteLine(2); }')
git('add','Assets/Editor/Editor.cs','game/Assets/UsesPackage.cs')
git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','--no-gpg-sign','-qm','editor fallback')
const runtime=join(root,version,'System.Runtime.dll')
const consoleRef=join(cwd,dag,'System.Console.ref.dll')
for(const {name} of graph.assemblies){
  if(name==='Assembly-CSharp-Editor')continue
  write(dag+name+'.rsp','-define:UNITY_EDITOR\n-r:"'+core+'"\n-r:"'+runtime+'"\n'+
    (name==='Game'?'-r:"'+consoleRef+'"\n':''))
}
copyFileSync(join(root,version,'System.Console.dll'),consoleRef)
await check('saved',['--unity-refs',project],false,true)
await check('hit',['--unity-refs',project],false,true)
const implicitPack=join(cwd,'implicit-bundle')
execFileSync('dotnet',[...cli,'--unity-refs',project,'--export-unity-refs',implicitPack],{stdio:'pipe'})
await check('saved',['--unity-refs',implicitPack],false,true)
// A neighbouring asmdef has no such compiler input. Do not grant it Game's package.
write('game/Assets/Editor/Isolated.cs','class Isolated { void Log() => System.Console.WriteLine(3); }')
git('add','game/Assets/Editor/Isolated.cs')
git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','--no-gpg-sign','-qm','isolate packages')
await check('saved',['--unity-refs',project],false,true,true)
await check('saved',['--unity-refs',implicitPack],false,true,true)

write('pkg/Base.asmdef',{name:'Contracts'})
for(const [name,other] of [['LoopA','LoopB'],['LoopB','LoopA']]){
  write(name+'/assembly.asmdef',{name,references:[other],autoReferenced:false})
  write(name+'/Code.cs','public class '+name+' {}')
}
git('add','pkg','LoopA','LoopB')
git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','--no-gpg-sign','-qm','cycle')
const cyclic=await check('saved',[],true)
assert.deepEqual(await check('hit',[],true),cyclic)
console.log('PASS: Git-only asmdef, GUID, asmref, implicit and nested assemblies, cross-assembly navigation, cache, cycles and portable references')
