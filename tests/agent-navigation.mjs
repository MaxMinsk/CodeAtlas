// Run the bundled skill against the stock backend, including a dirty checkout.
import assert from 'node:assert/strict'
import {execFileSync,spawnSync} from 'node:child_process'
import {resolve} from 'node:path'
import {report} from './diagnostics-zip.mjs'
import {unityFixture} from './unity-fixture.mjs'

const atlas=resolve(process.argv[2]??'bin/Release/net10.0/CodeAtlas.dll')
const script=resolve('skills/codeatlas/scripts/navigate.py')
const {git,repo,withServer,write,asmdef,commit,close}=unityFixture(atlas)
const python=process.platform==='win32'?'python':'python3'
const samples=[]
function run(port,ok,...args){
  const start=performance.now()
  const p=spawnSync(python,[script,...args],{cwd:repo,windowsHide:true,encoding:'utf8',timeout:6000,
    env:{...process.env,CODEATLAS_BIN:atlas,CODEATLAS_PORT:port}})
  if(p.error)throw p.error
  assert.equal(p.status===0,ok,p.stderr+p.stdout)
  const reply=JSON.parse(p.stdout)
  assert.equal(reply.ok,ok)
  if(ok){
    assert.equal(reply.source,'live')
    assert(!('snapshot' in reply || 'timings' in reply || 'cliTimings' in reply))
    samples.push(Math.round(performance.now()-start))
  }
  return reply
}

try{
  git('init','-q','-b','main')
  asmdef('Contracts')
  asmdef('Game',['Contracts'])
  const contract='Assets/Contracts/IRule.cs', consumer='Assets/Game/Use Rule.cs'
  write(contract,'public interface IRule { int Apply(); }')
  write('Assets/Game/Rule.cs','class Rule : IRule { public int Apply()=>1; }')
  write(consumer,'class Reader { int Read(IRule rule)=>rule.Apply(); }')
  write('Assets/Game/Other.cs','class Other { int Apply()=>0; int Run()=>Apply(); }')
  write('Assets/Game/Nested.cs',String.raw`namespace Tools {
    class A { public int Process()=>0; }
    class B { public class \u0052ule { public int Process()=>1; } }
    class C { public int Process()=>2; }
  }`)
  const sha=commit('contracts')
  let port
  await withServer(['--ref','HEAD','--watch','0','--no-cache'],async server=>{
    await server.ready(sha)
    port=server.port
    write(consumer,'class Reader {}')
    write('Assets/Game/New.cs','class New { int Read(IRule rule)=>rule.Apply(); }')
    for(const [command,name] of [['usages','IRule.Apply'],['implementations','IRule.Apply'],
      ['callers','IRule.Apply'],['calls','Reader.Read']]){
      const reply=run(port,true,command,name)
      assert.equal(reply.sha,sha)
      const reference=execFileSync('dotnet',[atlas,'agent',command,name,'--compact','--repo',repo,'--port',port])
      assert.deepEqual(reply.result,JSON.parse(reference).result)
      assert.equal(reply.result.items.length,1)
      if(command==='usages')assert.equal(reply.result.items[0].file,consumer)
    }
    assert.equal(run(port,true,'definition','--file',consumer,'--line','1','--column','44').result.file,contract)
    assert.deepEqual(run('0',true,'assemblies','Game','--port',port).result.items[0].dependencies,['Contracts'])
    assert.equal(run(port,true,'definition','Tools.B.Rule.Process').result.line,3)
    assert.equal(run(port,true,'definition','C.Process').result.line,4)
    const ambiguous=run(port,false,'definition','Apply','--limit','1')
    assert.equal(ambiguous.candidates.length,1)
    assert.equal(ambiguous.nextOffset,1)
    for(const args of [['check'],['index'],['impact','--changed'],['usages','IRule','--local'],
      ['definition','IRule','--standalone'],['definition','IRule','--ref','HEAD~1']]){
      assert.match(run(port,false,...args).code,/arguments/)
    }
    assert.match(run('0',false,'definition','IRule').code,/port/)
    const other=unityFixture(atlas)
    try{
      other.git('init','-q','-b','main')
      other.write('Rule.cs','class Rule {}')
      other.commit('separate checkout')
      assert.match(run(port,false,'definition','IRule','--repo',other.repo).error,/wrong_project/)
    }finally{other.close()}
    const diagnostics=await report(server.base.slice(0,-5))
    if(diagnostics.errorLog){
      const failures=diagnostics.errorLog.navigation
      assert(failures.some(row=>row.command==='definition' && row.failure==='ambiguous' && row.exitCode===2))
      assert(!JSON.stringify(failures).includes('Apply'))
    }
    commit('move caller')
    assert.match(run(port,false,'definition','IRule').error,/wrong_revision/)
  })
  assert.match(run(port,false,'definition','IRule').code,/connection|timeout/)
  console.log('PASS optional HEAD navigation, live query wall times (ms)',samples)
}finally{close()}
