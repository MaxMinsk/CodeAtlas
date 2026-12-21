// Run after dotnet build -c Release.
import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {rmSync,writeFileSync} from 'node:fs'
import {testPort} from './loopback.mjs'
import {tmpdir} from 'node:os'
import {basename,dirname,join,resolve} from 'node:path'
import {setTimeout as pause} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'

const fixture=fileURLToPath(new URL('./fixture.mjs',import.meta.url))
const repo=execFileSync(process.execPath,[fixture,'1200'],{encoding:'utf8'}).trim()
assert.equal(dirname(resolve(repo)),resolve(tmpdir()))
assert.match(basename(repo),/^CodeAtlas test /)
const dll=process.argv[2]??fileURLToPath(new URL('../bin/Release/net10.0/CodeAtlas.dll',import.meta.url))
const path='Assets/Тест с пробелом/Hit.cs'
const source='public class Hit { public int Run() => Game.Unit1.Read0(1); }'
const untracked='Assets/Untracked.cs'
const git=(...args)=>execFileSync('git',args,{cwd:repo,encoding:'utf8'}).trim()
let child, exited, spawnError, log=''

try{
  const definition='Assets/Profile.asmdef'
  const sha=git('rev-parse','develop')
  const otherSha=git('rev-parse','other')
  writeFileSync(join(repo,path),'// changed in the checkout')
  writeFileSync(join(repo,untracked),'public class Untracked {}')

  const port=String(await testPort())

  child=spawn('dotnet',[dll,'--repo',repo,'--ref','develop','--no-cache','--port',port],{windowsHide:true})
  exited=new Promise(resolve=>child.once('close',resolve))
  child.on('error',error=>{spawnError=error})
  for(const stream of [child.stdout,child.stderr]) stream.on('data',chunk=>{log=(log+chunk).slice(-12000)})
  const deadline=Date.now()+120_000

  async function get(route,query={},expected=200){
    const url='http://127.0.0.1:'+port+'/api/'+route+'?'+new URLSearchParams(query)
    // A cold runner is also indexing the 1,200-file fixture. The assertions
    // below still require the preview to be available before index publication.
    const started=Date.now()
    try{
      const response=await fetch(url,{signal:AbortSignal.timeout(20000)})
      assert.equal(response.status,expected,route+' '+new URLSearchParams(query))
      if(expected===200)return await response.json()
      await response.body?.cancel()
    }catch(error){
      if(error.name!=='TimeoutError')throw error
      throw new Error('Timed out after '+(Date.now()-started)+' ms requesting '+url,{cause:error})
    }
  }

  async function waitForStatus(predicate,description){
    while(Date.now()<deadline){
      if(spawnError) throw spawnError
      if(child.exitCode!==null || child.signalCode!==null) throw new Error('Server exited')
      try{
        const status=await get('status')
        assert(!status.stats.error,status.stats.error)
        if(predicate(status)) return status
      }catch(error){
        if(error.cause?.code!=='ECONNREFUSED') throw error
      }
      await pause(30)
    }
    throw new Error('Timed out waiting for '+description)
  }

  const preview=await waitForStatus(status=>status.preview || status.ready,'preview')
  assert.equal(preview.ready,false,'The preview must arrive before indexing completes')
  assert.equal(preview.preview,true)
  assert.equal(preview.sha,sha)
  assert(preview.files.includes(path))
  assert.notEqual(preview.files[0],path)
  assert(!preview.files.includes(untracked))
  assert(preview.history.some(revision=>revision.sha && sha.startsWith(revision.sha)))
  assert.deepEqual(await get('documents',{sha}),[definition])
  assert.equal((await get('search',{sha,scope:'files',q:'profile.asmdef'}))[0].file,definition)
  assert.deepEqual((await get('file',{sha,path:definition})).lines,['{"name":"Profile"}'])

  const [file,openStatus,blame,results,note]=await Promise.all([
    get('file',{sha,path}),
    get('status',{sha,path}),
    get('blame',{sha,path}),
    get('search',{sha,scope:'files',q:'Hit.cs'}),
    get('file',{sha,path:'note.txt'}),
    get('file',{sha:otherSha,path:'note.txt'},409),
    get('file',{sha,path:untracked},404),
    get('file',{sha,path:'Assets/Missing.cs'},404),
    get('file',{sha:otherSha,path},409),
  ])
  assert.equal(file.path,path)
  assert.equal(note.plainText,true)
  assert.deepEqual(note.lines,['ignored'])
  assert(!preview.files.includes('note.txt'))
  assert.deepEqual(file.lines,[source])
  assert.equal(file.pending,true)
  assert.equal(typeof file.scanned,'boolean')
  assert.deepEqual(file.members,[])
  const tokens=file.tokens.flat().filter(Boolean)
  assert(tokens.some(token=>token.style==='kw' && source.slice(token.start,token.start+token.length)==='public'))
  assert(tokens.every(token=>token.id==null))
  assert.equal(openStatus.ready,false)
  assert.equal(openStatus.preview,true)
  assert.equal(typeof openStatus.stats.fileScanned,'boolean')
  assert.deepEqual(blame.map(row=>row.sha),[sha.slice(0,7)])
  assert.deepEqual(results.map(hit=>[hit.file,hit.kind]),[[path,'File']])

  const ready=await waitForStatus(status=>status.ready,'the completed semantic index')
  assert.equal(ready.sha,sha)
  assert(!ready.preview)
  assert(ready.files.includes(path))
  const indexed=await get('file',{sha,path})
  assert(!indexed.pending)
  assert.deepEqual(indexed.lines,file.lines)
  assert(indexed.members.some(member=>member.declaration.kind==='Method'))
  assert(indexed.tokens.flat().some(token=>typeof token?.id==='number'))
  console.log('PASS: preview file list, Git text, lexical tokens, blame and file search before semantic publication')
}catch(error){
  throw new Error(error.message+'\nServer log:\n'+log,{cause:error})
}finally{
  if(child && child.exitCode===null && child.signalCode===null && !spawnError) child.kill()
  await exited
  rmSync(repo,{recursive:true,force:true})
}
