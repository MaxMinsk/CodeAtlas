// Run dotnet build -c Release, then node tests/diagnostics.mjs [DLL or published executable].
import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {once} from 'node:events'
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {testPort} from './loopback.mjs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {setTimeout as pause} from 'node:timers/promises'
import {unzip} from './diagnostics-zip.mjs'

const atlas=resolve(process.argv[2]??'bin/Release/net10.0/CodeAtlas.dll')
const command=atlas.endsWith('.dll')?'dotnet':atlas
const entry=atlas.endsWith('.dll')?[atlas]:[]
const workspace=mkdtempSync(join(tmpdir(),'private-diagnostics-root-'))
const repo=join(workspace,'private-repository-name')
const branch='private-branch-name'
const file='private-source-file.cs'
const author='private-author-name'
const secret='private-remote-credential'
const remote=`https://example:${secret}@github.com/private-owner/private-project.git`
const env={...Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key))),
  GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(workspace,'gitconfig'),GIT_ALLOW_PROTOCOL:'file',
  GIT_AUTHOR_NAME:author,GIT_AUTHOR_EMAIL:'private-author@example.invalid',
  GIT_COMMITTER_NAME:author,GIT_COMMITTER_EMAIL:'private-author@example.invalid'}
const git=(...args)=>execFileSync('git',args,{cwd:repo,env,encoding:'utf8',stdio:'pipe'}).trim()
const privateValues=[workspace,repo,branch,file,author,secret,remote,'private-owner','private-project','private-commit-message',
  'PrivateAssemblyName','PrivateSourceType','PrivateMissingValue','private-author@example.invalid']
const sessions=new Set()
let sha

function check(report){
  const json=JSON.stringify(report)
  for(const value of [...privateValues,sha,sha.slice(0,7)])assert(!json.includes(value.replaceAll('\\','\\\\')),value)
  assert.doesNotMatch(json,/https?:\/\/|(?:"sha"|"path"|"message"|"token"|"ref"|"target"|"repositoryKey"|"name"):/)
  assert.equal(report.schemaVersion,1)
  assert.match(report.runtime.backend,/^\d+(\.\d+){2,3}$/)
  assert.match(report.runtime.dotnet,/^\d+(\.\d+){2,3}$/)
  assert.match(report.runtime.osVersion,/^\d+(\.\d+){1,3}$/)
  assert(report.runtime.processorCount>=1)
  assert(report.events.length>0 && report.events.length<=32)
  return report
}

async function wait(callback,message){
  for(let i=0;i<220;i++){
    const result=await callback()
    if(result)return result
    await pause(50)
  }
  throw Error(message)
}

async function start(desktop,caching=false){
  let address
  const mode=desktop?['--desktop']:[]
  if(!desktop){
    const port=await testPort()
    address='http://127.0.0.1:'+port
    mode.push('--port',String(port))
  }
  const cache=caching?['--cache-dir',join(workspace,'cache')]:['--no-cache']
  const child=spawn(command,[...entry,'--repo',repo,'--ref',branch,...cache,'--offline','--unity','--watch',desktop?'1':'0',...mode],{env,windowsHide:true})
  const closed=once(child,'close')
  let stdout='',stderr=''
  child.stdout.on('data',chunk=>stdout+=chunk)
  child.stderr.on('data',chunk=>stderr+=chunk)
  const session={
    child,closed,
    async stats(){
      const response=await fetch(address+'/api/status')
      assert.equal(response.status,200)
      return (await response.json()).stats
    },
    async historyFailure(){
      // Only this fixture and its child Git processes see the private config.
      // A broken Git invocation must not expose stderr in the ZIP.
      writeFileSync(env.GIT_CONFIG_GLOBAL,'[core]\n  abbrev = invalid-private-value\n')
      try{
        const response=await fetch(address+'/api/history?'+new URLSearchParams({sha}))
        assert.equal(response.status,502)
        await response.arrayBuffer()
      }finally{writeFileSync(env.GIT_CONFIG_GLOBAL,'')}
    },
    async openRevision(id){
      const headers={Origin:address,'Content-Type':'application/json','X-CodeAtlas-Session':(await session.stats()).serverId}
      const response=await fetch(address+'/api/revision?'+new URLSearchParams({sha,id}),{method:'POST',headers,body:'{}'})
      assert.equal(response.status,200)
      assert.equal((await response.json()).sha,id)
    },
    async queryGraph(command,expected){
      const headers={Origin:address,'Content-Type':'application/json','X-CodeAtlas-Session':(await session.stats()).serverId}
      const response=await fetch(address+'/api/agent/query?sha='+sha,{method:'POST',headers,body:JSON.stringify({command,value:file})})
      assert.equal(response.status,expected)
      await response.arrayBuffer()
    },
    async health(filters){
      const response=await fetch(address+'/api/index/health?'+new URLSearchParams({sha,...filters}))
      assert.equal(response.status,200)
      return response.json()
    },
    async readHistory(){
      const data=await fetch(address+'/api/file-history?'+new URLSearchParams({sha,path:'Assets/'+file,stream:true}))
      assert.equal(data.status,200)
      return data.text()
    },
    get log(){return stdout+'\n'+stderr},
    reports(){return [...stdout.matchAll(/^CODEATLAS_DIAGNOSTICS (\{[^\r\n]+\})\r?$/gm)].map(match=>check(JSON.parse(match[1])))},
    async report(){
      const response=await fetch(address+'/api/diagnostics.zip',{signal:AbortSignal.timeout(5000)})
      assert.equal(response.status,200)
      assert.equal(response.headers.get('content-type'),'application/zip')
      assert.match(response.headers.get('content-disposition'),/codeatlas-diagnostics\.zip/)
      assert.equal(response.headers.get('cache-control'),'no-store')
      assert.equal(response.headers.get('content-security-policy').includes("connect-src 'self' ipc: http://ipc.localhost"),desktop)
      return check(unzip(Buffer.from(await response.arrayBuffer())))
    },
    async close(){
      if(desktop)child.stdin.end()
      else child.kill()
      await Promise.race([closed,pause(5000,undefined,{ref:false}).then(()=>{throw Error('Test sidecar did not stop')})])
      sessions.delete(session)
    }
  }
  sessions.add(session)
  if(desktop)address=await wait(()=>/^CODEATLAS_READY (http:\/\/127\.0\.0\.1:\d+)\r?$/m.exec(stdout)?.[1],'Desktop handshake missing')
  await wait(async()=>{
    if(child.exitCode!==null)throw Error('CodeAtlas exited early')
    try{
      const report=await session.report()
      if(report.index.ready && report.events.some(event=>event.kind==='indexReady'))return report
    }catch(error){if(error.cause?.code!=='ECONNREFUSED')throw error}
  },'CodeAtlas did not finish indexing')
  return session
}

try{
  mkdirSync(repo)
  git('init','-q','-b',branch)
  git('remote','add','origin',remote)
  mkdirSync(join(repo,'Assets'))
  writeFileSync(join(repo,'Assets','Private.asmdef'),'{"name":"PrivateAssemblyName","references":["PrivateDependency"]}\n')
  privateValues.push('PrivateDependency')
  writeFileSync(join(repo,'Assets',file),'using UnityEngine; public class PrivateSourceType { Camera camera; public int Read() => PrivateMissingValue; }\n')
  git('add','.')
  git('commit','-qm','private-commit-message')
  const previous=git('rev-parse','HEAD')
  privateValues.push(previous,previous.slice(0,7))
  git('commit','--allow-empty','-qm','private-commit-message')
  sha=git('rev-parse','HEAD')
  assert.throws(()=>execFileSync(command,[...entry,'--desktop','--repo',join(workspace,'private-missing-repository')],{env,encoding:'utf8',stdio:'pipe',timeout:5000}),error=>{
    assert.equal(error.status,2)
    const line=error.stdout.split(/\r?\n/).find(output=>output.startsWith('CODEATLAS_DIAGNOSTICS '))
    assert(line,'Desktop startup failure should have a safe structured report')
    const startup=check(JSON.parse(line.slice('CODEATLAS_DIAGNOSTICS '.length)))
    assert.equal(startup.events[0].kind,'serverFailed')
    assert.equal(startup.events[0].failure,'io')
    return true
  })

  const browser=await start(false)
  const health=await browser.health({assembly:'privateassembly',file:'source-file'})
  assert(health.matches>0)
  assert(health.entries.every(e=>e.assembly==='PrivateAssemblyName'&&e.file.endsWith(file)))
  const reason=Object.keys(health.reasons).find(key=>key.includes('CS0246'))
  assert(reason)
  assert((await browser.health({reason})).entries.every(e=>e.code==='CS0246'))
  assert.equal((await browser.health({assembly:'absent'})).matches,0)
  assert.equal((await browser.health({file:'absent'})).matches,0)
  await browser.readHistory()
  await browser.readHistory()
  const local=await browser.report()
  const history=local.background.fileHistory
  assert.equal(history.requests,2)
  assert.equal(history.hits,1)
  assert.equal(history.last.outcome,'cached')
  assert.equal(history.last.records,1)
  assert(Number.isInteger(history.last.firstMs)&&history.last.firstMs>=0)
  assert.equal(local.settings.desktop,false)
  assert.equal(local.index.files,1)
  assert(local.index.errors>0)
  assert.equal(local.unity.enabled,true)
  assert.equal(local.unity.assemblies,1)
  const {unity,monitor}=await browser.stats()
  assert.equal(unity.unresolvedExternal,1)
  for(const key of ['assemblies','edges','external','unresolvedExternal','excludedAssemblies','fallbackAssemblies',
    'assembliesWithoutCore','textOnly','warnings']){
    assert(Number.isInteger(unity[key]),key)
    assert.equal(local.unity[key],unity[key],key)
  }
  assert.equal(local.unity.editorReferences,unity.editorRefs)
  assert.equal(monitor,null)
  assert.equal(local.background.pr.building,false)
  assert.equal(local.background.pr.capacity,null)
  assert.equal(local.unity.health.source,'git')
  assert.equal(local.unity.health.coreModule,false)
  assert.equal(local.roslyn.assembliesWithErrors,1)
  assert.deepEqual(local.roslyn.byProfile,[{profile:'git',assembliesWithErrors:1,errors:local.index.errors,missingReferences:0}])
  assert(local.roslyn.groups.some(g=>g.code==='CS0246' && g.knownSymbols.includes('UnityEngine')))
  assert.match(local.summary,/CS0246 x 2/)
  assert.match(local.summary,/Unity DLLs are not loaded/)
  assert.equal(local.cache.state,'disabled')
  await browser.openRevision(previous)
  const completed=await wait(async()=>{
    const m=(await browser.stats()).monitor
    return m?.ready && !m.building && m
  },'Revision did not finish')
  assert.equal(completed.target,previous)
  assert.equal(completed.items[0].state,'ready')
  const pr=(await browser.report()).background.pr
  for(const key of ['building','retained','capacity','active','open'])assert.equal(pr[key],completed[key],key)
  assert.equal(pr.checkedAt,completed.checked)
  assert.equal(pr.buildFailed,false)
  assert.equal(pr.pollFailed,false)
  privateValues.push('invalid-private-value')
  await browser.historyFailure()
  const event=(await browser.report()).events.find(e=>e.kind==='gitReviewFailed')
  assert.equal(event?.failure,'invalidOperation')
  assert(event.components.includes('git'))
  assert.deepEqual(browser.reports(),[])
  await browser.close()

  // A pinned CLI failure never reaches the sidecar. Its sanitized record
  // must still be in the next report for this checkout, even after restart.
  const closedPort=String(await testPort())
  assert.throws(()=>execFileSync(command,[...entry,'agent','definition',secret,'--repo',repo,'--port',closedPort],
    {env,stdio:'pipe',timeout:10000}))
  const sidecar=await start(true)
  const initial=sidecar.reports()
  assert(initial.some(report=>report.events.some(event=>event.kind==='started')))
  assert.equal((await sidecar.report()).settings.desktop,true)
  await sidecar.queryGraph('search',200)
  await sidecar.queryGraph(file,400)
  const count=sidecar.reports().length
  await wait(()=>sidecar.reports().length>count&&sidecar.reports().at(-1).agent.total===2,'No periodic structured agent report from desktop')
  const journal=sidecar.reports().at(-1).agent
  const errors=sidecar.reports().at(-1).errorLog
  assert(errors.requests.some(r=>r.area==='agent' && r.status===400 && r.elapsedMs>=0))
  assert(errors.cli.some(r=>r.command==='definition' && r.stage==='discovery' &&
    ['http','timeout'].includes(r.failure) && r.exitCode===1 && r.elapsedMs>=0))
  assert.equal(journal.failed,1)
  assert.deepEqual(journal.recent.map(r=>r.operation),['search','unknown'])
  assert.equal(journal.recent[1].outcome,'invalid')
  assert.match((await sidecar.report()).summary,/Agent search \| ok/)
  git('update-ref','-d','refs/heads/'+branch)
  const failure=await wait(()=>sidecar.reports().at(-1)?.events.find(event=>event.kind==='indexFailed'),'Structured indexing failure missing')
  assert.equal(failure.failure,'invalidOperation')
  assert(failure.components.includes('git'))
  assert.equal((await sidecar.report()).index.failed,true)
  await sidecar.close()
  // A transitive source type needs an explicit assembly reference in the leaf.
  // Classify the missing identity without exporting it, including on cache hits.
  for(const [id,refs,code] of [
    ['PrivateBase',[],'public class Parent {}'],
    ['PrivateMiddle',['PrivateBase'],'public class Middle : Parent {}'],
    ['PrivateLeaf',['PrivateMiddle'],'public class Leaf : Middle {}']
  ]){
    privateValues.push(id)
    const dir=join(repo,'Assets',id)
    mkdirSync(dir)
    writeFileSync(join(dir,id+'.asmdef'),JSON.stringify({name:id,references:refs}))
    writeFileSync(join(dir,id+'.cs'),code)
  }
  git('add','.')
  git('commit','-qm','transitive reference')
  sha=git('rev-parse','HEAD')
  for(const state of ['saved','hit']){
    const checked=await start(false,true)
    const report=await checked.report()
    assert.equal(report.cache.state,state)
    assert(report.roslyn.missingAssemblyKinds.Source>0)
    assert.equal(report.roslyn.byProfile[0].missingReferences,report.roslyn.missingAssemblyKinds.Source)
    assert.equal(report.summary.includes('Restored index built'),state==='hit')
    await checked.close()
  }
  console.log('PASS: browser ZIP, desktop periodic reports, structured failures, redaction, and desktop-only IPC policy')
}catch(error){
  for(const session of sessions)console.error(session.log)
  throw error
}finally{
  for(const session of sessions){
    if(session.child.exitCode===null && session.child.signalCode===null)session.child.kill()
    await session.closed
  }
  rmSync(workspace,{recursive:true,force:true,maxRetries:4})
}
