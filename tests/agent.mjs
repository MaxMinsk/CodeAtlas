import assert from 'node:assert/strict'
import {checkTable} from './agent-table.mjs'
import {execFileSync,spawn,spawnSync} from 'node:child_process'
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,realpathSync,rmSync} from 'node:fs'
import {once} from 'node:events'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {setTimeout as pause} from 'node:timers/promises'

// macOS can expose the temporary folder through /var while Git reports /private/var.
// Use the physical checkout path for both the server and the CLI.
const dir=mkdtempSync(join(realpathSync(tmpdir()),'Atlas worktree '))
const repo=join(dir,'Starfall'),client=join(dir,'agent')
const exe=resolve(process.argv[2]??'bin/Release/net10.0/CodeAtlas.dll')
const env={...Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key))),
  GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(dir,'config'),GIT_AUTHOR_NAME:'Agent',
  GIT_AUTHOR_EMAIL:'agent@example.invalid',GIT_COMMITTER_NAME:'Agent',GIT_COMMITTER_EMAIL:'agent@example.invalid'}
const git=(cwd,...args)=>execFileSync('git',args,{cwd,env,encoding:'utf8',stdio:'pipe'}).trimEnd()
const source='Save Game.cs'
const change=(name,body)=>writeFileSync(join(client,name),body)
let server,base,session
async function launch(...options){
  server=spawn('dotnet',[exe,'--desktop','--repo',client,'--no-cache','--ref','HEAD',...options],{env,windowsHide:true})
  server.stderr.pipe(process.stderr)
  let output=''
  server.stdout.on('data',s=>output+=s)
  for(let i=0;i<160;i++){
    if(server.exitCode!==null)throw Error(output)
    base=output.match(/CODEATLAS_READY (http:\/\/127\.0\.0\.1:\d+)/)?.[1]
    if(base){
      const info=await (await fetch(base+'/api/status')).json()
      session=info.stats.serverId
      if(session&&info.ready)return
    }
    await pause(100)
  }
  throw Error('Desktop did not start')
}
async function stop(){
  if(!server||server.exitCode!==null)return
  const exit=once(server,'exit')
  server.stdin.end()
  await exit
}

async function post(endpoint,data,expected=200,key=session){
  const res=await fetch(base+'/api/'+endpoint,{method:'POST',headers:{Origin:base,'Content-Type':'application/json','X-CodeAtlas-Session':key},body:JSON.stringify(data)})
  const text=await res.text()
  assert.equal(res.status,expected,text.slice(0,250))
  return text&&JSON.parse(text)
}
const pull=(...args)=>post('branches/pull',...args)
function run(ok,...args){
  const r=spawnSync('dotnet',[exe,'agent',...args,'--repo',client],{env,encoding:'utf8',windowsHide:true,timeout:30000})
  assert.equal(r.status===0,ok,args.join(' ')+' '+r.stdout+' '+r.stderr)
  const data=JSON.parse(r.stdout)
  assert.equal(data.ok,ok)
  return data
}
const cmd=(...args)=>run(true,...args)
const save=(cwd,message)=>{git(cwd,'add','.');git(cwd,'commit','-qm',message);return git(cwd,'rev-parse','HEAD')}
try{
  git(dir,'init','-q','-b','develop',repo)
  const code='class Game {\n    public void First(){ Second(); }\n    void Second(){ Third(); }\n    void Third(){}\n}\nclass Other { void First(){} }\n'
  writeFileSync(join(repo,source),code)
  mkdirSync(join(repo,'Core'))
  writeFileSync(join(repo,'Core','Core.asmdef'),'{"name":"Core"}')
  writeFileSync(join(repo,'Core','Types.cs'),'public interface ITest {} public class Test : ITest {}')
  const sha=save(repo,'initial')
  git(dir,'clone','-q',repo,client)
  // Invalid CLI combinations are usage errors, including when table output
  // was requested. Keep the error envelope independent of the transport.
  for(const [input,message] of [
    [['impact','--changed','--table','--table'],'Duplicate option --table'],
    [['trace','Game.First','Third','--to-column','2'],'Provide --to-file and --to-line with --to-column.'],
    [['changed-symbols','--table','--base','HEAD','--snapshot','x'],'Use --local only with graph commands on HEAD. Omit --base and --ref.'],
    [['wait-ready','--cache-dir',dir],'Choose a running port or a standalone index.'],
    [['file',source,'--line','3','--end-line','2','--link'],'Invalid --end-line, expected 3..2147483647.'],
    [['diff',source,'--file',source],'Choose one file.']
  ]){
    const result=spawnSync('dotnet',[exe,'agent',...input,'--repo',client],{env,encoding:'utf8',windowsHide:true,timeout:10000})
    assert.equal(result.status,2,input.join(' '))
    assert.deepEqual(JSON.parse(result.stdout),{ok:false,error:message,candidates:null,nextOffset:null})
  }
  await launch()
  const port=['--port',new URL(base).port]
  const live=(...args)=>cmd(...args,...port)
  const status=live('status')
  assert.equal(status.status.sha,sha)
  assert.equal(status.requestedRef,'HEAD')
  assert.equal(status.checkoutBranch,'develop')
  assert.equal(status.status.branch,'develop')
  assert.equal(status.detached,false)
  assert.equal(live('wait-ready','--timeout','5').indexedSha,sha)
  assert.equal(live('file',source,'--link').verified,true)
  assert.equal(live('file','missing.cs','--link').verified,false)
  assert(!JSON.stringify(status).includes(session))
  assert.equal(live('index').source,'live')
  assert.equal(live('index','--local').cache,'clean')
  assert.equal(live('trace','Game.First','Third','--depth','1').result.found,false)
  assert.deepEqual(live('trace','Game.First','Game.Third','--compact').result.path.map(item=>item.line),[2,3])
  assert.equal(live('trace','Third','Third').result.path.length,0)
  assert.equal(live('impact','Third','--depth','2').result.callers.items.length,2)
  assert.equal(live('impact','ITest').result.implementations.items.length,1)
  const small=live('context','Second','--budget','256').result
  assert(Buffer.byteLength(JSON.stringify(small))<=1024)
  assert(small.items.some(item=>item.kind==='source'))
  assert(live('context','Second').result.items.some(item=>item.kind==='caller'))
  run(false,'index','--local','--ref','develop',...port)
  run(false,'trace','Game.First','Third','--depth','13',...port)
  run(false,'context','Second','--budget','0',...port)
  assert(live('search','Second').result.items.length>0)
  assert.equal(live('snippet',source,'--line','2','--limit','1').result.nextOffset,1)
  assert(live('outline',source).result.items.some(s=>s.name==='Third'))
  assert.equal(live('definition','--file',source,'--line','2','--column','26').result.name,'Second')
  assert.equal(live('usages','Third').result.items[0].line,3)
  assert.equal(live('implementations','ITest').result.items.length,1)
  assert.equal(run(false,'definition','First',...port).candidates.length,2)
  assert.deepEqual(live('calls','First','--file',source,'--line','2','--depth','2').result.items.map(e=>e.to.name),['Second','Third'])
  assert.deepEqual(live('callers','Third','--depth','2').result.items.map(e=>e.from.name),['Second','First'])
  for(const query of [['callers','Third','--depth','2'],['usages','Third'],['trace','Game.First','Game.Third']])
    checkTable(live(...query,'--compact'),live(...query,'--table'))
  run(false,'diff','--table',...port)
  assert.equal(run(false,'callers','First','--table',...port).candidates.length,2)
  const cache=['--cache-dir',join(dir,'cache')]
  assert.equal(cmd('index',...cache).source,'standalone')
  const cached=cmd('assemblies','Core',...cache)
  assert.equal(cached.result.items[0].name,'Core')
  assert.equal(cached.cache,'hit')
  change(source,code.replace('Third();','Intermediate();').replace('void Third()', 'void Intermediate(){ Third(); }\n    void Third()'))
  git(client,'add',source)
  change(source,readFileSync(join(client,source),'utf8').replace('Third();','Extra.Finish();'))
  change('Extra.cs','static class Extra { public static void Finish(){} }\n')
  rmSync(join(client,'Core','Types.cs'))
  change('.gitignore','Ignored.cs\n')
  change('Ignored.cs','class NotIndexed {}')
  const before=git(client,'status','--porcelain=v1')
  const staged=git(client,'ls-files','--stage')
  const combined=live('check','--compact')
  assert.equal(combined.freshnessChecked,true)
  assert.equal(combined.timings.captures,2)
  const local=live('changed-symbols')
  assert.equal(combined.snapshot,local.snapshot)
  assert.deepEqual(combined.result.changes,local.result.symbols)
  assert.equal(combined.result.changeCount,local.result.symbols.items.length)
  const pin=['--snapshot',combined.snapshot]
  checkTable(live('check','--compact','--normalized',...pin),live('check','--table',...pin))
  const first=live('check','--limit','1',...pin).result
  assert(first.summary.hasMore)
  assert.equal(first.changes.nextOffset,1)
  const next=live('check','--limit','1','--offset','1',...pin).result
  assert.deepEqual(next.changes.items,[local.result.symbols.items[1]])
  assert.equal(first.summary.tests,combined.result.summary.tests)
  const filtered=live('check','--file','Extra.cs',...pin).result
  assert(filtered.changeCount>0&&filtered.changes.items.every(x=>x.file==='Extra.cs'))
  const missing=live('check','--file','Ignored.cs',...pin).result
  assert.equal(missing.changeCount,0)
  assert(missing.warnings.items.some(x=>x.includes('No changed C# source')))
  checkTable(local,live('changed-symbols','--table'))
  assert.equal(local.changedFiles,3)
  const edits=local.result.symbols.items
  assert(edits.some(m=>m.name?.includes('Intermediate')&&m.kind==='added'))
  assert(edits.some(m=>m.name?.includes('Finish')&&m.kind==='added'))
  assert(edits.some(m=>m.name==='ITest'&&m.kind==='removed'))
  assert(edits.some(m=>m.name?.includes('Second')&&m.kind==='modified'))
  const trace=live('trace','Game.First','Extra.Finish','--local','--compact')
  assert.equal(trace.cache,'memory')
  assert.deepEqual(trace.result.path.map(e=>e.to),['Second','Intermediate','Finish'])
  assert.equal(live('impact','Finish','--local').result.callers.items[0].from.name,'Intermediate')
  assert.equal(live('index','--local').result.files,2)
  run(false,'impact','Extra.Finish','--changed',...port)
  run(false,'impact','--changed','--local','--base','HEAD',...port)
  const batch=live('impact','--changed','--compact')
  checkTable(live('impact','--changed','--compact','--normalized'),live('impact','--changed','--table'))
  assert.equal(batch.snapshot,local.snapshot)
  assert.deepEqual(combined.result.callers,batch.result.callers)
  assert.deepEqual(combined.result.tests,batch.result.tests)
  assert.deepEqual(combined.result.coverage,batch.result.coverage)
  assert(batch.result.symbols.items.some(s=>s.name==='ITest'&&s.revision==='base'))
  assert(batch.result.symbols.items.some(s=>s.name==='Finish'&&s.revision==='current'))
  const graph=(data,status=200,key=session)=>post('local/graph',{head:sha,view:'all',...data},status,key)
  await graph({action:'prepare'},403,'invalid')
  const progressId='a'.repeat(32)
  await graph({action:'progress',progressId},403,'invalid')
  await graph({action:'prepare',progressId:'bad'},400)
  const disk=await graph({action:'prepare',progressId})
  assert.equal((await graph({action:'progress',progressId})).phase,'Waiting for local index')
  assert.equal(disk.sha,local.snapshot)
  const stagedIndex=await graph({action:'prepare',view:'staged'})
  const repeatStaged=await graph({action:'prepare',view:'staged'})
  assert.equal(repeatStaged.cache,'memory')
  assert.equal(repeatStaged.snapshot,stagedIndex.snapshot)
  await graph({action:'file',snapshot:disk.snapshot,path:source},409)
  const stagedSource=await graph({action:'file',view:'staged',snapshot:stagedIndex.snapshot,path:source})
  assert(stagedSource.lines.some(s=>s.includes('Intermediate(){ Third();')))
  const unstaged=await graph({action:'prepare',view:'unstaged'})
  assert.equal(unstaged.cache,'memory')
  assert.equal(unstaged.sha,disk.sha)
  const unstagedReport=await graph({action:'impact',view:'unstaged',snapshot:unstaged.snapshot})
  assert(!unstagedReport.symbols.items.some(s=>s.name==='Second'))
  assert(unstagedReport.symbols.items.some(s=>s.name==='Intermediate'))
  const branchIndex=await graph({view:'branch',action:'prepare',target:sha})
  const branchReport=await graph({view:'branch',snapshot:branchIndex.snapshot,action:'impact'})
  assert.equal(branchReport.summary.methods,batch.result.summary.methods)
  const oldSource=await graph({view:'branch',snapshot:branchIndex.snapshot,action:'file',path:'Core/Types.cs',previous:true})
  assert.match(oldSource.lines[0],/interface ITest/)
  change('Extra.cs','static class Extra { public static void Finish(){} }\nclass Checks { [NUnit.Framework.Test] public void Verify(){ new Game().First(); Extra.Finish(); } [Fact] public void Indirect(){ new Game().First(); } }\n')
  const impact=live('impact','--changed','--file',source)
  assert.deepEqual(impact.result.tests.items.map(t=>t.name).sort(),['Indirect','Verify'])
  assert.equal(impact.result.summary.tests,2)
  assert.equal(live('impact','--changed','--file',source,'--depth','1').result.summary.tests,0)
  const page=live('impact','--changed','--limit','1').result.tests
  assert.equal(page.nextOffset,1)
  assert.equal(live('impact','--changed','--limit','1','--offset','1').result.tests.items.length,1)
  assert.equal(live('definition','ITest').result.name,'ITest')
  run(false,'definition','Finish',...port)
  run(false,'definition','NotIndexed','--local',...port)
  change('Extra.cs','static class Extra { public static void Finish(){ int x=1; } }\n')
  assert.notEqual(live('index','--local').snapshot,local.snapshot)
  assert.equal(cmd('index','--local','--plain',...cache).cache,'saved')
  assert.equal(cmd('index','--local','--plain',...cache).cache,'hit')
  assert.equal(cmd('changed-symbols','--local',...cache).result.symbols.items.some(m=>m.name==='ITest'&&m.kind==='removed'),true)
  change('Core/Local.cs','class LocalSource { public void Work() {} }\n')
  assert.equal(cmd('impact','LocalSource.Work','--local',...cache).result.assembly,'Core')
  rmSync(join(client,'Core','Local.cs'))
  assert.equal(git(client,'status','--porcelain=v1'),before)
  assert.equal(git(client,'ls-files','--stage'),staged)
  assert.equal(git(client,'rev-parse','HEAD'),sha)
  git(client,'restore','--staged','--worktree','.')
  for(const file of ['Extra.cs','Ignored.cs','.gitignore'])rmSync(join(client,file))
  assert.equal(live('index','--local').cache,'clean')
  assert.equal(live('changes',source,'--line','2','--link').route,'#local=all&diff=Save%20Game.cs&diffLine=2&diffSide=RIGHT')
  assert.equal(live('file','a#b.cs','--line','2','--end-line','3','--link').url,base+'/#file=a%23b.cs&line=2&col=1&endLine=3&source=1')
  assert.equal(live('commit','HEAD','--link').route,'#commit='+sha)
  assert.equal(live('changes','--line','5',source,'--base','origin/develop','--link').route,
    '#local=branch&base=origin%2Fdevelop&diff=Save%20Game.cs&diffLine=5&diffSide=RIGHT')
  assert.equal(live('assembly','Core','--link').route,'#assemblies=Core')
  assert.equal(live('pr','32','--link').route,'#pr=32')
  run(false,'file','../outside','--link',...port)
  await post('agent/query?sha='+sha,{command:'index'},403,'wrong')
  await post('agent/query?sha=stale',{command:'index'},409)
  const request={branch:'develop',sha}
  writeFileSync(join(repo,'README.md'),'Upstream')
  const target=save(repo,'upstream')
  await pull(request,403,'wrong')
  await pull({...request,branch:'other'},409)
  const plan=await pull(request)
  assert.equal(plan.upstream,'origin/develop')
  assert.equal(git(client,'rev-parse','HEAD'),sha)
  await pull({...plan,upstream:'origin/other'},409)
  change('new.md','untracked')
  await pull(plan,409)
  rmSync(join(client,'new.md'))
  change(source,code.replace('class Game','class NewGame'))
  git(client,'add',source)
  assert.equal(cmd('diff','--view','staged').items[0].path,source)
  assert(cmd('diff',source).lines.some(l=>l.includes('NewGame')))
  const context={branch:'develop',head:sha,view:'all',path:source}
  const reader='1'.repeat(32),pr={pull:'Studio/Game#71',reader}
  const ask={...pr,action:'pr-ask',head:sha,path:source,line:2,side:'LEFT',text:'Old body',body:'Is this safe?'}
  const {questions:[questionOne]}=await post('local',ask)
  assert.equal(cmd('comments').total,0)
  const inbox=cmd('questions')
  assert.equal(inbox.pull,'studio/game#71')
  assert.equal(inbox.items[0].head,sha)
  assert.equal(inbox.items[0].side,'LEFT')
  assert.equal(inbox.items[0].id,questionOne.id)
  const another={pull:'Studio/Game#72',reader:'2'.repeat(32)}
  await post('local',{...ask,...another})
  const ambiguous=cmd('questions')
  assert(ambiguous.choosePull&&ambiguous.choices.length===2&&!ambiguous.items)
  assert.equal(cmd('questions','71').total,1)
  await post('local',{...another,action:'pr-leave'})
  assert.equal(cmd('questions').pull,inbox.pull)
  await post('local',{...pr,action:'pr-leave'})
  assert(cmd('questions').choosePull)
  const answer=cmd('reply',questionOne.id,'--body','Private answer').reply
  run(false,'reply',questionOne.id,'--body','Duplicate')
  assert.equal(cmd('questions','Studio/Game#71').total,0)
  assert.equal(cmd('questions',questionOne.id).thread.messages.at(-1).body,answer.body)
  await post('local',{...pr,action:'pr-read',id:questionOne.id,preview:answer.id})
  await post('local',{...pr,action:'pr-ask',id:questionOne.id,body:'What about the old code?'})
  run(false,'reply',questionOne.id,'--body','Stale')
  const follow=cmd('questions','71').items[0]
  assert.notEqual(follow.id,questionOne.id)
  assert.equal(follow.earlier,2)
  assert.equal(cmd('questions',follow.id).thread.messages[1].read,true)
  const diff=await post('local',{...context,action:'file'})
  await post('local',{...context,action:'add',side:'RIGHT',line:1,body:'Review',text:'class NewGame {',patch:diff.stamp})
  const note=cmd('comments').items[0]
  assert.equal(note.body,'Review')
  const reply=cmd('reply',note.id,'--body','Updated Game.').reply
  assert.equal(cmd('comments').total,0)
  const waiting=cmd('comments','--history',source).items[0]
  assert.equal(waiting.status,'waiting')
  run(false,'comments','--history')
  run(false,'comments',source,'--history','--limit','6')
  assert.equal(waiting.lastReply,'Updated Game.')
  assert.equal(waiting.from,'agent')
  assert(!('text' in waiting||'replies' in waiting||'patch' in waiting))
  assert.equal(cmd('comments',source,'--thread',note.id).thread.replies[0].id,reply.id)
  run(false,'comments','Other.cs','--thread',note.id)
  await post('local',{...context,action:'respond',id:note.id,body:'One more detail'})
  assert.equal(cmd('comments').items[0].replies.at(-1).fromUser,true)
  assert.match((await post('local',{...context,action:'preview'})).text,/Updated Game\./)
  await post('local',{...context,action:'resolve',id:note.id})
  run(false,'reply',note.id,'--body','Too late')
  for(let i=0;i<3;i++){
    const {added}=await post('local',{...context,action:'code-add',sourceSha:sha,line:1,text:'class Game {',body:'Long '.repeat(1000)})
    await post('local',{...context,action:'resolve',id:added.id})
  }
  const recent=cmd('comments',source,'--history')
  assert.equal(recent.total,4)
  assert.equal(recent.items.length,3)
  assert.equal(recent.nextOffset,3)
  assert(recent.items.every(n=>n.question.length<=120))
  assert.equal(cmd('comments','--file',source,'--history','--offset','3').items[0].id,note.id)
  run(false,'comments','--search',' ')
  run(false,'comments','--search','Review','--thread',note.id)
  run(false,'comments','--search','Review','--limit','6')
  const hit=cmd('comments','--search','UPDATED GAME')
  assert.equal(hit.total,1)
  assert.equal(hit.items[0].id,note.id)
  assert.equal(hit.items[0].field,'agent')
  assert.equal(hit.items[0].preview,'Updated Game.')
  assert.equal(cmd('comments','Other.cs','--search','Updated Game').total,0)
  const {added:question}=await post('local',{...context,action:'code-add',sourceSha:sha,line:1,text:'class NewGame {',
    body:'Background '.repeat(100)+'FindThisTerm'+' details'.repeat(50)})
  const pending=cmd('comments')
  assert.equal(pending.items.length,1)
  assert.equal(pending.related.total,4)
  assert.equal(pending.related.byFile[source],4)
  assert.equal(pending.related.examples.length,2)
  assert.equal(pending.related.examples[0].id,note.id)
  assert.equal(pending.related.examples[0].from,'user')
  assert(!JSON.stringify(pending.related).includes('class NewGame'))
  const middle=cmd('comments',source,'--search','findthisterm').items[0]
  assert(middle.preview.includes('FindThisTerm')&&middle.preview.length<=120)
  const byCode=cmd('comments','--search','class Game')
  assert.equal(byCode.items.length,3)
  assert.equal(byCode.items[0].field,'excerpt')
  await post('local',{...context,action:'resolve',id:question.id})
  assert.equal(cmd('comments').total,0)
  await pull(plan,409)
  git(client,'restore','--staged','--worktree',source)
  assert.equal((await pull(plan)).result,'updated')
  assert.equal(git(client,'rev-parse','HEAD'),target)
  assert.equal(readFileSync(join(client,'README.md'),'utf8'),'Upstream')
  assert.equal(cmd('changed-symbols','--base',sha,'--ref',target,...cache).result.files,0)
  const clean=cmd('check','--base',sha,'--ref',target,...cache)
  assert.equal(clean.result.changeCount,0)
  assert.equal(clean.result.summary.hasMore,false)
  assert.equal(cmd('impact','--changed','--base',sha,'--ref',target,...cache).result.summary.symbols,0)
  await pull(plan,409)
  assert.equal((await pull({...plan,sha:target})).result,'current')
  change('local.md','local')
  const ahead=save(client,'ahead')
  assert.equal((await pull({...plan,sha:ahead})).result,'ahead')
  writeFileSync(join(repo,'other.md'),'divergent')
  save(repo,'diverge')
  assert.match((await pull({...plan,sha:ahead},409)).error,/diverged/)
  assert.equal(git(client,'rev-parse','HEAD'),ahead)
  git(client,'branch','--unset-upstream')
  await pull({...plan,sha:ahead},409)
  console.log('PASS agent CLI including local graph, trace, impact, context, changed symbols, desktop routes, local review and guarded pull')
  await stop()
  const {checkFieldCases}=await import('./agent-field.mjs')
  await checkFieldCases({client,dir,git,save,change,launch:async()=>{await launch('--unity-auto');return base},cmd,run,env,exe})
}finally{
  await stop()
  rmSync(dir,{recursive:true,force:true,maxRetries:3})
}
