import assert from 'node:assert/strict'
import {checkTable} from './agent-table.mjs'
import {mkdirSync,rmSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {spawnSync} from 'node:child_process'
import {report} from './diagnostics-zip.mjs'

export async function checkFieldCases({client,dir,git,save,change,launch,cmd,run,env,exe}){
  const unit=(name,references=[])=>{
    mkdirSync(join(client,name))
    change(name+'/'+name+'.asmdef',JSON.stringify({name,references}))
  }
  unit('Contracts')
  unit('Logic',['Contracts','NotIndexed'])
  unit('Readers',['Contracts'])
  unit('Checks',['Contracts','Logic'])
  change('Contracts/IFlag.cs','public interface IFlag { bool Enabled {get;} void Go(int x); void Go(string s); }')
  const flag=`public class Flag:IFlag {
  public bool Enabled => false;
  public void Go(int x) { }
  public void Go(string s) { }
}`
  const alt=flag.replace('class Flag','class Alt').replace('public bool Enabled','bool IFlag.Enabled')
  change('Logic/Flag.cs',flag)
  change('Logic/Alt.cs',alt)
  change('Readers/Consumer.cs',`public class Consumer {
  public bool Read(IFlag flag)=>flag.Enabled;
  public bool Upstream(IFlag f)=>Read(f);
  public void RunInt(IFlag f)=>f.Go(1);
  public void RunString(IFlag f)=>f.Go("abc");
}
class OtherFlag { public bool Enabled=>true; bool Ignore()=>Enabled; }`)
  change('Checks/Check.cs',`class TestAttribute:System.Attribute {}
class Check {
  [Test] public bool VerifyFlag()=>new Flag().Enabled;
  public bool ReadAlt()=>((IFlag)new Alt()).Enabled;
}`)
  change('Checks/Init.cs',Array.from({length:25},(_,i)=>'class Type'+i+' { void Initialize(){} }').join('\n'))
  change('Checks/Bad.cs','class Bad { MissingOne value; }')
  change('Checks/Hidden.cs','version https://git-lfs.github.com/spec/v1\n')
  change('Checks/Binary.cs','foo\0bar')
  const sha=save(client,'contracts')
  const other=join(dir,'linked')
  git(client,'worktree','add','--detach',other,sha)
  writeFileSync(join(other,'New.cs'),'class Linked {}')
  const base=await launch()
  const port=['--port',new URL(base).port]
  const live=(...args)=>cmd(...args,...port)
  const linked=(status,...args)=>{
    const p=spawnSync('dotnet',[exe,'agent',...args,'--repo',other],{env,encoding:'utf8',timeout:30000})
    assert.equal(p.status,status,p.stdout)
    return JSON.parse(p.stdout)
  }
  assert.equal(linked(1,'wait-ready',...port).code,'wrong_project')
  assert.equal(linked(0,'status',...port).detached,true)
  assert.equal(linked(0,'index','--local','--standalone','--cache-dir',join(dir,'linked-cache')).changedSources,1)
  assert.equal(live('status','--ref','HEAD~1').code,'wrong_revision')
  change('note.md','no semantic changes')
  assert.equal(live('changed-symbols').cache,'clean')
  assert.equal(live('assemblies','Contracts').result.items[0].dependencies.length,0)
  const deps=live('assemblies','Logic').result.items[0]
  assert.deepEqual(deps.dependencies,['Contracts'])
  assert.deepEqual(deps.unresolvedExternal,['NotIndexed'])
  run(false,'assemblies','NotIndexed',...port)
  const ambiguous=run(false,'definition','Initialize','--limit','2','--offset','20',...port)
  assert.equal(ambiguous.candidates.length,2)
  assert.equal(ambiguous.nextOffset,22)
  const diag=live('diagnostics','Checks').result
  assert.deepEqual(diag.skipped.items.map(x=>x.reason).sort(),['binaryOrInvalidText','gitLfsPointer'])
  assert.equal(live('diagnostics','Checks','--file','Checks/Bad.cs').result.locations.items[0].code,'CS0246')
  change('Logic/Flag.cs',flag.replace('false','true'))
  const impact=['impact','--changed','--compact']
  function check(result){
    const possible=result.possibleConsumers.items
    assert.deepEqual(result.callers.items.map(x=>x.name),['VerifyFlag'])
    assert.deepEqual(result.tests.items.map(x=>x.name),['VerifyFlag'])
    assert(possible.some(x=>x.name==='Read'&&x.contract.includes('IFlag.Enabled')&&x.relationship==='possibleViaInterface'),JSON.stringify(possible))
    assert(possible.some(x=>x.name==='Upstream'))
    assert(!possible.some(x=>x.name==='Ignore'))
    assert.equal(result.contracts.items[0].implementations,2)
    assert(result.coverage.current.incomplete)
    assert(result.warnings.items.length)
  }
  const current=live(...impact)
  check(current.result)
  const pin=['--snapshot',current.snapshot]
  const normalized=live(...impact,...pin,'--normalized','--limit','1')
  assert(normalized.result.members.items[0].caller&&normalized.result.members.items[0].test)
  assert(normalized.result.summary.hasMore&&!normalized.result.summary.truncated)
  assert.equal(normalized.timings.captures,0)
  checkTable(normalized,live('impact','--changed',...pin,'--table','--limit','1'))
  checkTable(live(...impact,...pin,'--normalized','--limit','1','--offset','1'),
    live(...impact,...pin,'--table','--limit','1','--offset','1'))
  checkTable(live('impact','Flag.Enabled',...pin,'--compact'),live('impact','Flag.Enabled',...pin,'--table'))
  checkTable(live('diagnostics','Checks',...pin),live('diagnostics','Checks',...pin,'--table'))
  assert(live('impact','Flag.Enabled',...pin).result.possibleConsumers.items.some(x=>x.name==='Read'))
  change('Logic/Flag.cs',flag.replace('int x) { }','int x) { x++; }'))
  assert.equal(live('snippet','Logic/Flag.cs',...pin).result.items[1].text.includes('true'),true)
  const edited=live(...impact)
  assert.notEqual(edited.snapshot,current.snapshot)
  assert.deepEqual(edited.result.possibleConsumers.items.map(x=>x.name),['RunInt'])
  run(false,'index',...pin,...port)
  change('Logic/Flag.cs',flag)
  change('Logic/Alt.cs',alt.replace('false','true'))
  assert(live(...impact).result.possibleConsumers.items.some(x=>x.name==='Read'))
  change('Logic/Alt.cs',alt)
  change('Checks/Bad.cs','class Bad { MissingTwo value; }')
  const delta=live('diagnostics','--local').result.coverage.diagnostics
  assert(delta.comparable&&delta.added===1&&delta.removed===1,JSON.stringify(delta))
  change('Checks/Bad.cs','class Bad { MissingOne value; }')
  change('Logic/New.cs','class Untracked {}')
  const extra=live('index','--local')
  assert.equal(extra.changedSources,1)
  rmSync(join(client,'Logic/New.cs'))
  rmSync(join(client,'Logic/Alt.cs'))
  assert.notEqual(live('index','--local').snapshot,extra.snapshot)
  change('Logic/Alt.cs',alt)
  change('Logic/Logic.asmdef','{"name":"Logic","references":["Contracts"]}')
  const config=live('index','--local')
  assert.equal(config.snapshotInputs,1)
  assert.equal(config.changedSources,0)
  assert.deepEqual(live('assemblies','Logic','--snapshot',config.snapshot).result.items[0].unresolvedExternal,[])
  live('search','private-query-123')
  const zip=await report(base)
  assert(zip.agent.failed>0&&zip.agent.active===0&&zip.agent.recent.length===16)
  assert(zip.agent.recent.some(x=>x.local?.pinned&&x.timings.captures===0))
  assert(zip.agent.recent.some(x=>x.impact?.possible>0))
  assert.equal(zip.index.skipReasons.length,2)
  assert(zip.roslyn.diagnosticSitesComplete)
  assert.doesNotMatch(JSON.stringify(zip),/MissingOne|MissingTwo|IFlag|private-query|Contracts|Flag\.cs|Linked|NotIndexed|VerifyFlag|\.asmdef|class Untracked/)
  change('Logic/Logic.asmdef',JSON.stringify({name:'Logic',references:['Contracts','NotIndexed']}))
  change('Logic/Flag.cs',flag.replace('false','true'))
  const end=save(client,'update getter')
  const compare=[...impact,'--base',sha,'--ref',end,'--cache-dir',join(dir,'compare')]
  check(cmd(...compare).result)
  const combined=['check','--base',sha,'--ref',end,'--cache-dir',join(dir,'compare')]
  const result=cmd(...combined,'--compact').result
  check(result)
  assert.equal(result.changeCount,1)
  checkTable(cmd(...combined,'--compact','--normalized'),cmd(...combined,'--table'))
  const cached=cmd(...compare)
  checkTable(cmd(...compare,'--normalized'),cmd(...compare,'--table'))
  check(cached.result)
  assert.equal(cached.cache,'hit')
  assert.equal(cached.result.coverage.diagnostics.comparable,true)
  console.log('PASS agent contract dispatch, coverage, immutable snapshots, linked checkout, diagnostics ZIP and paging')
}
