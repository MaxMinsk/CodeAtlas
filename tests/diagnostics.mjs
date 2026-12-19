// Run dotnet build -c Release, then node tests/diagnostics.mjs [DLL or published executable].
import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {once} from 'node:events'
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {createServer} from 'node:net'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {setTimeout as pause} from 'node:timers/promises'
import {inflateRawSync} from 'node:zlib'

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

function unzip(buffer){
  const end=buffer.length-22
  assert.equal(buffer.readUInt32LE(end),0x06054b50)
  assert.equal(buffer.readUInt16LE(end+10),2)
  const center=buffer.readUInt32LE(end+16)
  assert.equal(buffer.readUInt32LE(center),0x02014b50)
  assert.equal(buffer.subarray(center+46,center+46+buffer.readUInt16LE(center+28)).toString('utf8'),'diagnostics.json')
  const header=buffer.readUInt32LE(center+42)
  assert.equal(buffer.readUInt32LE(header),0x04034b50)
  const data=header+30+buffer.readUInt16LE(header+26)+buffer.readUInt16LE(header+28)
  const bytes=buffer.subarray(data,data+buffer.readUInt32LE(center+20))
  const report=JSON.parse((buffer.readUInt16LE(center+10)===8?inflateRawSync(bytes):bytes).toString('utf8'))
  const next=center+46+buffer.readUInt16LE(center+28)+buffer.readUInt16LE(center+30)+buffer.readUInt16LE(center+32)
  assert.equal(buffer.subarray(next+46,next+46+buffer.readUInt16LE(next+28)).toString(),'summary.txt')
  const pos=buffer.readUInt32LE(next+42)
  const start=pos+30+buffer.readUInt16LE(pos+26)+buffer.readUInt16LE(pos+28)
  const content=buffer.subarray(start,start+buffer.readUInt32LE(next+20))
  assert.equal((buffer.readUInt16LE(next+10)===8?inflateRawSync(content):content).toString(),report.summary)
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
    const portProbe=createServer().listen(0,'127.0.0.1')
    await once(portProbe,'listening')
    const {port}=portProbe.address()
    await new Promise(done=>portProbe.close(done))
    address='http://127.0.0.1:'+port
    mode.push('--port',String(port))
  }
  const cache=caching?['--cache-dir',join(workspace,'cache')]:['--no-cache']
  const child=spawn(command,[...entry,'--repo',repo,'--ref',branch,...cache,'--offline','--unity','--watch','1',...mode],{env,windowsHide:true})
  const closed=once(child,'close')
  let stdout='',stderr=''
  child.stdout.on('data',chunk=>stdout+=chunk)
  child.stderr.on('data',chunk=>stderr+=chunk)
  const session={
    child,closed,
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
  writeFileSync(join(repo,'Assets','Private.asmdef'),'{"name":"PrivateAssemblyName"}\n')
  writeFileSync(join(repo,'Assets',file),'using UnityEngine; public class PrivateSourceType { Camera camera; public int Read() => PrivateMissingValue; }\n')
  git('add','.')
  git('commit','-qm','private-commit-message')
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
  assert.equal(local.unity.health.source,'git')
  assert.equal(local.unity.health.coreModule,false)
  assert.equal(local.roslyn.assembliesWithErrors,1)
  assert.deepEqual(local.roslyn.byProfile,[{profile:'git',assembliesWithErrors:1,errors:local.index.errors,missingReferences:0}])
  assert(local.roslyn.groups.some(g=>g.code==='CS0246' && g.knownSymbols.includes('UnityEngine')))
  assert.match(local.summary,/CS0246 x 2/)
  assert.match(local.summary,/Unity DLLs are not loaded/)
  assert.equal(local.cache.state,'disabled')
  assert.deepEqual(browser.reports(),[])
  await browser.close()

  const sidecar=await start(true)
  const initial=sidecar.reports()
  assert(initial.some(report=>report.events.some(event=>event.kind==='started')))
  assert.equal((await sidecar.report()).settings.desktop,true)
  const count=sidecar.reports().length
  await wait(()=>sidecar.reports().length>count,'No periodic structured report from desktop')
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
