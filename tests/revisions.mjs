// Run after dotnet build -c Release. Usage: node tests/revisions.mjs [path/to/CodeAtlas.dll]
import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {once} from 'node:events'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {createServer} from 'node:net'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {setTimeout as pause} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'

const dll=process.argv[2] ? resolve(process.argv[2])
  : fileURLToPath(new URL('../bin/Release/net10.0/CodeAtlas.dll',import.meta.url))
const repo=mkdtempSync(join(tmpdir(),'CodeAtlas revisions '))
const git=(...args)=>execFileSync('git',args,{cwd:repo,encoding:'utf8'}).trim()
const write=(path,source)=>writeFileSync(join(repo,path),source+'\n')
function commit(message){
  git('add','-A')
  git('commit','--no-gpg-sign','-qm',message)
  return git('rev-parse','HEAD')
}

let child,closed,spawnError,log=''
try{
  git('init','-q','-b','main')
  git('config','core.autocrlf','false')
  git('config','user.name','Revision Fixture')
  git('config','user.email','fixture@example.invalid')
  write('Service.cs','public static class Service { public static int EarlierValue() => 17; }')
  write('Caller.cs','public class Caller { public int Read() => Service.EarlierValue(); }')
  write('Before.cs','public class Before {}')
  const guide='Guide café.md'
  const deleted='Retired.txt'
  const untracked='Checkout-only.txt'
  const binary='Binary.txt'
  const lfs='Pointer.txt'
  const oversized='Oversized.txt'
  const oldGuide=['# Historical guide','Shared line from the first commit.']
  const newGuide=['# Current guide','Shared line from the first commit.']
  const retired=['Archived instructions.']
  const writeLines=(path,lines)=>writeFileSync(join(repo,path),lines.join('\n'))
  writeLines(guide,oldGuide)
  writeLines(deleted,retired)
  write(binary,'\0binary')
  write(lfs,'version https://git-lfs.github.com/spec/v1\noid sha256:'+'0'.repeat(64)+'\nsize 8192')
  write(oversized,'Oversized line.\n'.repeat(128))
  const earlier=commit('Historical snapshot')

  write('Service.cs','public static class Service { public static int CurrentValue() => 29; }')
  write('Caller.cs','public class Caller { public int Read() => Service.CurrentValue(); }')
  rmSync(join(repo,'Before.cs'))
  write('After.cs','public class After {}')
  writeLines(guide,newGuide)
  rmSync(join(repo,deleted))
  const primary=commit('Primary snapshot')
  write(guide,'A different guide in the working tree.')
  write(deleted,'An untracked replacement for the deleted file.')
  write(untracked,'A file that only exists in the working tree.')

  const unreachable=git('commit-tree',primary+'^{tree}','-m','Unreachable snapshot')
  assert.notEqual(unreachable,primary)
  assert.equal(git('remote'),'')

  const probe=createServer().listen(0,'127.0.0.1')
  await once(probe,'listening')
  const port=String(probe.address().port)
  const released=once(probe,'close')
  probe.close()
  await released
  const origin='http://127.0.0.1:'+port
  child=spawn('dotnet',[dll,'--repo',repo,'--ref','main','--offline','--no-cache','--max-kib','1','--port',port],{windowsHide:true})
  closed=new Promise(done=>child.once('close',done))
  child.on('error',error=>{spawnError=error})
  for(const stream of [child.stdout,child.stderr]) stream.on('data',chunk=>{log=(log+chunk).slice(-12000)})

  async function request(route,query={},expected=200,options={}){
    const url=origin+'/api/'+route+'?'+new URLSearchParams(query)
    const response=await fetch(url,{...options,signal:AbortSignal.timeout(5000)})
    const body=await response.text()
    assert.equal(response.status,expected,route+' '+new URLSearchParams(query)+': '+body)
    if(expected===200) return JSON.parse(body)
  }

  async function waitReady(query,description){
    const deadline=Date.now()+60_000
    while(Date.now()<deadline){
      if(spawnError) throw spawnError
      if(child.exitCode!==null || child.signalCode!==null) throw Error('CodeAtlas exited before indexing '+description)
      try{
        const status=await request('status',query)
        assert(!status.stats.error,status.stats.error)
        if(status.ready) return status
      }catch(error){
        if(error.cause?.code!=='ECONNREFUSED') throw error
      }
      await pause(50)
    }
    throw Error('Timed out waiting for '+description)
  }

  const initial=await waitReady({},'the primary snapshot')
  assert.equal(initial.sha,primary)
  assert.equal(initial.stats.branch,'main')
  assert(initial.stats.serverId,'Expected a session token for revision requests')
  function loadRevision(sha,id,expected=200,session=initial.stats.serverId){
    const headers={Origin:origin,'Content-Type':'application/json'}
    if(session) headers['X-CodeAtlas-Session']=session
    return request('revision',{sha,id},expected,{method:'POST',headers,body:'{}'})
  }

  const opened=await loadRevision(primary,earlier)
  assert.equal(opened.sha,earlier)
  const revision=await waitReady({revision:earlier,details:true},'the historical snapshot')
  assert.equal(revision.sha,earlier)
  assert(revision.files.includes('Before.cs'))
  assert(!revision.files.includes('After.cs'))

  const historicalFile=await request('file',{sha:earlier,path:'Caller.cs'})
  assert.match(historicalFile.lines.join('\n'),/Service\.EarlierValue\(\)/)
  const reference=historicalFile.tokens.flat().find(token=>token?.style==='method' && !token.declaration)
  assert.equal(typeof reference?.id,'number','Expected a resolved method reference in the historical index')
  const historicalSymbol=await request('symbol/'+reference.id,{sha:earlier})
  assert.equal(historicalSymbol.declaration.file,'Service.cs')
  assert.match(historicalSymbol.declaration.label,/EarlierValue/)
  assert(historicalSymbol.usages.some(usage=>usage.file==='Caller.cs'))
  const search=await request('search',{sha:earlier,scope:'text',q:'Service.EarlierValue'})
  assert(search.some(hit=>hit.file==='Caller.cs'))
  const history=await request('history',{sha:earlier})
  assert.deepEqual(history.map(row=>row.message),['Historical snapshot'])
  assert(earlier.startsWith(history[0].sha))

  const current=await request('status',{details:true})
  assert.equal(current.sha,primary)
  assert.equal(current.ready,true)
  assert.equal(current.stats.branch,'main')
  assert(current.files.includes('After.cs'))
  assert(!current.files.includes('Before.cs'))
  const primaryFile=await request('file',{sha:primary,path:'Caller.cs'})
  assert.match(primaryFile.lines.join('\n'),/Service\.CurrentValue\(\)/)
  await request('file',{sha:primary,path:'Before.cs'},404)
  await request('file',{sha:earlier,path:'After.cs'},404)
  const primaryHistory=await request('history',{sha:primary})
  assert.deepEqual(primaryHistory.map(row=>row.message),['Primary snapshot','Historical snapshot'])

  async function assertPlainText(sha,path,lines,commits){
    const data=await request('file',{sha,path})
    assert.deepEqual({
      path:data.path,lines:data.lines,plainText:data.plainText,tokens:data.tokens,members:data.members,blame:data.blame
    },{path,lines,plainText:true,tokens:[],members:[],blame:[]})
    const blame=await request('blame',{sha,path})
    assert.deepEqual(blame.map(row=>row.fullSha),commits)
    const annotated=await request('file',{sha,path,blame:true})
    assert.deepEqual(annotated.blame,blame)
    assert.deepEqual(annotated.lines,lines)
  }
  await assertPlainText(earlier,guide,oldGuide,[earlier,earlier])
  await assertPlainText(primary,guide,newGuide,[primary,earlier])
  await assertPlainText(earlier,deleted,retired,[earlier])
  for(const {sha,files} of [current,revision]){
    for(const path of [guide,deleted,untracked,binary,lfs,oversized]) assert(!files.includes(path),path)
    for(const route of ['file','blame']){
      await request(route,{sha,path:'Missing.md'},404)
      await request(route,{sha,path:untracked},404)
      await request(route,{sha,path:binary},415)
      await request(route,{sha,path:lfs},415)
      await request(route,{sha,path:oversized},413)
    }
  }
  await request('file',{sha:primary,path:deleted},404)
  await request('blame',{sha:primary,path:deleted},404)

  assert.equal(git('rev-parse','HEAD'),primary,'Revision indexing must leave the checkout on its primary commit')
  assert.equal(git('symbolic-ref','--short','HEAD'),'main')

  await loadRevision(primary,'not-a-sha',400)
  await loadRevision(primary,unreachable,404)
  await loadRevision(unreachable,earlier,409)
  await loadRevision(primary,earlier,403,null)
  console.log('PASS: historical revision selection, independent indexes and checkout, plain text and blame, and rejected requests')
}catch(error){
  if(log) error.message+='\nServer log:\n'+log
  throw error
}finally{
  if(child && child.exitCode===null && child.signalCode===null && !spawnError) child.kill()
  await closed
  rmSync(repo,{recursive:true,force:true,maxRetries:3})
}
