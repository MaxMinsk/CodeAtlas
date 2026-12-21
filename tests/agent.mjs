import assert from 'node:assert/strict'
import {execFileSync,spawn,spawnSync} from 'node:child_process'
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs'
import {once} from 'node:events'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {setTimeout as pause} from 'node:timers/promises'

const dir=mkdtempSync(join(tmpdir(),'Atlas worktree '))
const repo=join(dir,'Starfall'),client=join(dir,'agent')
const exe=resolve(process.argv[2]??'bin/Release/net10.0/CodeAtlas.dll')
const env={...Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key))),
  GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(dir,'config'),GIT_AUTHOR_NAME:'Agent',
  GIT_AUTHOR_EMAIL:'agent@example.invalid',GIT_COMMITTER_NAME:'Agent',GIT_COMMITTER_EMAIL:'agent@example.invalid'}
const git=(cwd,...args)=>execFileSync('git',args,{cwd,env,encoding:'utf8',stdio:'pipe'}).trimEnd()
const source='Save Game.cs'
const change=(name,body)=>writeFileSync(join(client,name),body)
let server,base,session
async function launch(){
  server=spawn('dotnet',[exe,'--desktop','--repo',client,'--no-cache','--ref','HEAD'],{env,windowsHide:true})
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
  await launch()
  const port=['--port',new URL(base).port]
  const live=(...args)=>cmd(...args,...port)
  const status=live('status')
  assert.equal(status.status.sha,sha)
  assert(!JSON.stringify(status).includes(session))
  assert.equal(live('index').source,'live')
  assert(live('search','Second').result.items.length>0)
  assert.equal(live('snippet',source,'--line','2','--limit','1').result.nextOffset,1)
  assert(live('outline',source).result.items.some(s=>s.name==='Third'))
  assert.equal(live('definition','--file',source,'--line','2','--column','26').result.name,'Second')
  assert.equal(live('usages','Third').result.items[0].line,3)
  assert.equal(live('implementations','ITest').result.items.length,1)
  assert.equal(run(false,'definition','First',...port).candidates.length,2)
  assert.deepEqual(live('calls','First','--file',source,'--line','2','--depth','2').result.items.map(e=>e.to.name),['Second','Third'])
  assert.deepEqual(live('callers','Third','--depth','2').result.items.map(e=>e.from.name),['Second','First'])
  const cache=['--cache-dir',join(dir,'cache')]
  assert.equal(cmd('index',...cache).source,'standalone')
  const cached=cmd('assemblies','Core',...cache)
  assert.equal(cached.result.items[0].name,'Core')
  assert.equal(cached.cache,'hit')
  assert.equal(live('changes',source,'--line','2','--link').route,'#local=all&diff=Save%20Game.cs&diffLine=2&diffSide=RIGHT')
  assert.equal(live('file','a#b.cs','--line','2','--end-line','3','--link').url,base+'/#file=a%23b.cs&line=2&col=1&endLine=3&source=1')
  assert.equal(live('commit','HEAD','--link').route,'#commit='+sha)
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
  const diff=await post('local',{...context,action:'file'})
  await post('local',{...context,action:'add',side:'RIGHT',line:1,body:'Review',text:'class NewGame {',patch:diff.stamp})
  const note=cmd('comments').items[0]
  assert.equal(note.body,'Review')
  const reply=cmd('reply',note.id,'--body','Updated Game.').reply
  assert.equal(cmd('comments').items[0].replies[0].id,reply.id)
  assert.match((await post('local',{...context,action:'preview'})).text,/Updated Game\./)
  await post('local',{...context,action:'resolve',id:note.id})
  run(false,'reply',note.id,'--body','Too late')
  assert.equal(cmd('comments').total,0)
  await pull(plan,409)
  git(client,'restore','--staged','--worktree',source)
  assert.equal((await pull(plan)).result,'updated')
  assert.equal(git(client,'rev-parse','HEAD'),target)
  assert.equal(readFileSync(join(client,'README.md'),'utf8'),'Upstream')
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
  console.log('Agent CLI, desktop routes, live and standalone graph, local review and guarded pull passed')
}finally{
  await stop()
  rmSync(dir,{recursive:true,force:true,maxRetries:3})
}
