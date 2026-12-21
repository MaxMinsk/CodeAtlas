// Replay edits against warm HEAD without Unity or an external repository.
import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {unityFixture} from './unity-fixture.mjs'

const atlas=process.argv[2]??'bin/Release/net10.0/CodeAtlas.dll'
const runs=Number(process.env.CODEATLAS_CONTRACT_RUNS??1)
const extra=Number(process.env.CODEATLAS_CONTRACT_FILES??0)
assert(Number.isInteger(runs)&&runs>=1&&runs<=50)
assert(Number.isInteger(extra)&&extra>=0&&extra<=5000)
const {git,repo,withServer,write,asmdef,commit,close}=unityFixture(atlas)
const execute=promisify(execFile)
const implementations=Array.from({length:5},(_,i)=>'Handler'+i)
const sources=new Set()
function source(path,body){
  sources.add(path)
  write('Assets/'+path,body+'\n')
}

function edit(name,type){
  source('Contracts/IRule.cs','public interface IRule { int '+name+'('+type+' value); }')
  for(const handler of implementations)
    source(handler+'/Rule.cs','public class '+handler+' : IRule { public int '+name+'('+type+' value) => (int)value; }')
}

function consumers(name){
  source('Readers/Reader.cs','public class Reader { public int ReadRule(IRule rule)=>rule.'+name+'(3); }')
  source('Checks/Check.cs','class TestAttribute:System.Attribute {} class Tests { [Test] public int CheckRule()=>new Handler0().'+name+'(3); }')
}

async function cli(port,...args){
  const start=performance.now()
  const {stdout}=await execute('dotnet',[atlas,'agent',...args,'--limit','100','--port',port,'--repo',repo],
    {windowsHide:true,timeout:120000})
  const reply=JSON.parse(stdout)
  assert.equal(reply.source,'live')
  return {...reply,wallMs:Math.round(performance.now()-start)}
}

async function parity(server,snapshot,sha,name){
  const pin=['--snapshot',snapshot]
  await withServer(['--ref',sha,'--no-cache'],async fresh=>{
    const full=await fresh.ready(sha)
    assert.equal(full.stats.progress.errors,0)
    assert.equal(full.stats.cache.state,'disabled')
    async function same(...args){
      const [overlay,rebuilt]=await Promise.all([cli(server.port,...args,...pin),cli(fresh.port,...args,'--ref',sha)])
      assert.equal(overlay.timings.captures,0)
      assert.deepEqual(overlay.result,rebuilt.result,args.join(' '))
      return overlay.result
    }
    const impl=await same('implementations','IRule.'+name)
    assert.equal(impl.items.length,5)
    const refs=await same('usages','IRule.'+name)
    assert(refs.items.some(x=>x.file.endsWith('/Reader.cs')))
    assert(!refs.items.some(x=>x.file.endsWith('/Other.cs')))
    await same('usages','Handler0.'+name)
    await same('outline','Assets/Contracts/IRule.cs')
  })
}

async function replay(server,label,name,type){
  edit(name,type)
  const start=performance.now()
  const [symbols,impact]=await Promise.all([cli(server.port,'changed-symbols'),cli(server.port,'impact','--changed','--compact')])
  const elapsedMs=Math.round(performance.now()-start)
  assert.equal(symbols.snapshot,impact.snapshot)
  assert.notEqual(symbols.sha,symbols.snapshot)
  assert.equal(symbols.changedSources,label==='rename'?8:6)
  const pair=[symbols,impact]
  const build=pair.find(x=>x.cache!=='memory')
  assert.equal(pair.filter(x=>x.cache==='memory').length,1)
  assert.equal(build.incremental.mode,'partial')
  assert.equal(build.timings.profile.source,'git')
  const frontier=build.timings.frontier
  assert.equal(frontier.direct,symbols.changedSources)
  assert.equal(frontier.downstream,label==='signature'?2:0)
  assert.equal(frontier.parsed,symbols.changedSources)
  assert.equal(frontier.syntaxReused,8+extra-symbols.changedSources)
  assert.equal(frontier.prepared,sources.size)
  assert.equal(pair.find(x=>x.cache==='memory').timings.frontier,null)
  const result=impact.result
  assert.equal(result.summary.errors,0)
  assert.equal(result.summary.skipped,0)
  assert(result.symbols.items.some(x=>x.name===name&&x.revision==='current'))
  if(label==='rename')assert(result.symbols.items.some(x=>x.name==='Apply'&&x.revision==='base'))
  assert(!result.summary.hasMore&&!result.summary.truncated)
  assert(result.tests.items.some(x=>x.name==='CheckRule'))
  assert(result.callers.items.some(x=>x.name==='ReadRule'))
  assert(!result.callers.items.some(x=>x.name==='Unrelated'))
  const combined=await cli(server.port,'check','--snapshot',impact.snapshot,'--compact')
  assert.equal(combined.timings.captures,0)
  assert.equal(combined.snapshot,impact.snapshot)
  const report=combined.result
  assert.deepEqual(report.changes,symbols.result.symbols)
  assert.equal(report.changeCount,report.changes.items.length)
  for(const [key,value] of Object.entries(result)){
    if(key!=='symbols')assert.deepEqual(report[key],value,key)
  }
  assert.equal(report.symbols.items.length,result.symbols.items.length)
  const roots=report.symbols.items.filter(x=>x.file==='Assets/Contracts/IRule.cs'&&x.kind==='Method')
  if(label==='signature'){
    assert.equal(roots.length,1)
    const [root]=roots
    assert.match(root.signature,/Apply\(long/)
    assert.match(root.oldSignature,/Apply\(int/)
    assert.equal(root.oldLine,1)
    assert.equal(root.oldColumn,root.column)
  }else{
    assert.equal(roots.length,2)
    assert(roots.some(x=>x.change==='removed'&&x.revision==='base'&&x.signature.includes('Apply(')))
    assert(roots.some(x=>x.change==='added'&&x.revision==='current'&&x.signature.includes('Evaluate(')))
  }
  const repeat=await cli(server.port,'impact','--changed','--compact')
  assert.equal(repeat.cache,'memory')
  assert.equal(repeat.timings.indexMs,0)
  assert.equal(repeat.snapshot,impact.snapshot)
  assert.deepEqual(repeat.result,result)
  const sample={label,elapsedMs,repeatMs:repeat.wallMs,commands:pair.map(({wallMs,cache,timings})=>({wallMs,cache,timings}))}
  console.log(JSON.stringify(sample))
  // Make the exact inputs available for a cold build without moving the live server's HEAD.
  git('add','-A')
  const sha=git('-c','user.name=Test','-c','user.email=test@example.invalid','commit-tree',git('write-tree'),'-p','HEAD','-m',label)
  await parity(server,impact.snapshot,sha,name)
  return sample
}

try{
  git('init','-q','-b','develop')
  write('ProjectSettings/ProjectVersion.txt','m_EditorVersion: 6000.9.77f1')
  asmdef('Contracts')
  for(const handler of implementations)asmdef(handler,['Contracts'])
  asmdef('Readers',['Contracts'])
  asmdef('Checks',['Contracts','Handler0'])
  asmdef('Independent')
  edit('Apply','int')
  consumers('Apply')
  source('Independent/Other.cs',`class Other { int Apply(int i)=>i; int Unrelated()=>Apply(1); }
#if NEXT_RULE
class NewMode {}
#else
class OriginalMode {}
#endif`)
  for(let i=0;i<extra;i++)source('Readers/Extra'+i+'.cs','class Extra'+i+' { IRule Identity(IRule value)=>value; }')
  const head=commit('initial contracts')
  const samples=[]
  for(let i=0;i<runs;i++){
    await withServer(['--ref','HEAD','--watch','0','--no-cache'],async server=>{
      await server.ready(head)
      samples.push(await replay(server,'signature','Apply','long'))
      consumers('Evaluate')
      samples.push(await replay(server,'rename','Evaluate','int'))
      consumers('Apply')
      if(i===runs-1){
        edit('Apply','int')
        // An unchanged path and blob must still be reparsed when its defines change.
        write('Assets/Independent/Independent.asmdef',{name:'Independent',references:[],autoReferenced:false,
          versionDefines:[{name:'Unity',expression:'6000.0',define:'NEXT_RULE'}]})
        const mode=await cli(server.port,'outline','Assets/Independent/Other.cs','--local')
        assert(mode.result.items.some(x=>x.name==='NewMode'))
        assert(!mode.result.items.some(x=>x.name==='OriginalMode'))
        assert.equal(mode.timings.frontier.parsed,1)
        assert.equal(mode.timings.frontier.syntaxReused,0)
        const config=await cli(server.port,'check','--snapshot',mode.snapshot)
        assert.equal(config.result.changeCount,0)
        assert(config.result.warnings.items.some(w=>w.includes('Compilation inputs changed')))
      }
    })
  }
  for(const label of ['signature','rename']){
    const times=samples.filter(x=>x.label===label).map(x=>x.elapsedMs).sort((a,b)=>a-b)
    console.log('PASS',label,{runs,sources:sources.size,p50:times[Math.floor((runs-1)/2)],max:times.at(-1)})
  }
}finally{close()}
