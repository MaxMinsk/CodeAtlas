// Run dotnet build -c Release, then node tests/documents-only.mjs [path/to/CodeAtlas.dll].
import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {setTimeout as pause} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'

const dll=process.argv[2]?resolve(process.argv[2]):fileURLToPath(new URL('../bin/Release/net10.0/CodeAtlas.dll',import.meta.url))
const workspace=mkdtempSync(join(tmpdir(),'CodeAtlas documents only '))
const repo=join(workspace,'repo')
const env={...Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_|^ATLAS_START_DIR$/i.test(key))),
  GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(workspace,'gitconfig'),GIT_ALLOW_PROTOCOL:'file',
  GIT_AUTHOR_NAME:'Fixture',GIT_AUTHOR_EMAIL:'fixture@example.invalid',
  GIT_COMMITTER_NAME:'Fixture',GIT_COMMITTER_EMAIL:'fixture@example.invalid'}
const git=(...args)=>execFileSync('git',args,{cwd:repo,env,encoding:'utf8',stdio:'pipe'}).trim()
const write=(path,content)=>writeFileSync(join(repo,path),content)
const readme='README.md',guide='Docs/Quick start.markdown',image='Docs/diagram.png',untracked='Local.md'
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg==','base64')
function commit(message){
  git('add','-A')
  git('commit','-qm',message)
  return git('rev-parse','HEAD')
}

async function run(current,older,cacheState){
  const managed=dll.endsWith('.dll')
  const child=spawn(managed?'dotnet':dll,[...(managed?[dll]:[]),'--desktop','--offline','--repo',repo,'--ref','main',
    '--cache-dir',join(workspace,'cache')],{cwd:workspace,env,windowsHide:true})
  const closed=new Promise(done=>child.once('close',done))
  let stdout='',stderr='',failure,origin
  child.on('error',error=>{failure=error})
  child.stdout.on('data',chunk=>stdout+=chunk)
  child.stderr.on('data',chunk=>stderr+=chunk)
  async function until(check,description){
    const deadline=Date.now()+30000
    while(Date.now()<deadline){
      if(failure)throw failure
      if(child.exitCode!==null || child.signalCode!==null)throw Error('Desktop server exited early')
      const value=await check()
      if(value)return value
      await pause(50)
    }
    throw Error('Timed out waiting for '+description)
  }
  async function request(route,query,expected=200,init={}){
    const response=await fetch(origin+'/api/'+route+'?'+new URLSearchParams(query),{...init,signal:AbortSignal.timeout(10000)})
    assert.equal(response.status,expected,route+' '+new URLSearchParams(query))
    if(expected!==200){await response.arrayBuffer();return}
    return route==='markdown-image'?Buffer.from(await response.arrayBuffer()):response.json()
  }
  const search=(sha,scope,q)=>request('search',{sha,scope,q})
  async function checkSnapshot(sha){
    const historical=sha===older
    const docs=historical?[readme]:[guide,readme]
    const status=await until(async()=>{
      const result=await request('status',historical?{revision:sha}:{})
      assert(!result.stats.error,result.stats.error)
      return result.ready && result
    },sha)
    assert.equal(status.sha,sha)
    assert.equal(status.stats.documentsOnly,true)
    assert.equal(status.stats.textOnly,true)
    assert.equal(status.stats.overall,100)
    assert.equal(status.stats.progress.symbols,0)
    assert.equal(status.stats.indexedFiles,docs.length)
    assert.equal(status.stats.cache.state,cacheState)
    assert.deepEqual(status.files.sort(),docs)
    assert.deepEqual((await request('documents',{sha})).sort(),docs)
    const history=await request('history',{sha})
    assert.deepEqual(history.map(row=>row.message),historical?['First edition']:['Add guide','First edition'])
    assert(sha.startsWith(history[0].sha))
    const file=await request('file',{sha,path:readme,blame:true})
    assert.equal(file.plainText,true)
    assert.deepEqual(file.lines,['# Handbook',historical?'Archived edition':'Current edition'])
    assert.deepEqual(file.blame.map(row=>row.fullSha),[older,sha])
    for(const scope of ['files','all']){
      const hits=await search(sha,scope,'.m')
      assert.deepEqual(hits.map(hit=>hit.file).sort(),docs)
      assert.deepEqual((await search(sha,scope,'readme.md')).map(hit=>hit.file),[readme])
    }
    assert.deepEqual((await search(sha,'files','quick start')).map(hit=>hit.file),historical?[]:[guide])
    const text=await search(sha,'text','EDITION')
    assert.deepEqual(text.map(hit=>[hit.file,hit.line,hit.text]),[[readme,2,file.lines[1]]])
    assert.deepEqual(await search(sha,'text','CheckoutOnly'),[])
    await request('file',{sha,path:untracked},404)
    if(historical){
      await request('file',{sha,path:guide},404)
      await request('markdown-image',{sha,path:image},404)
    }else{
      const nested=await request('file',{sha,path:guide})
      assert.deepEqual(nested.lines,['# Введение','![Diagram](diagram.png)'])
      assert.deepEqual((await search(sha,'text','введение')).map(hit=>hit.file),[guide])
      assert.deepEqual(await request('markdown-image',{sha,path:image}),png)
    }
    return status.stats
  }
  try{
    origin=await until(()=>/^CODEATLAS_READY (http:\/\/127\.0\.0\.1:\d+)\r?$/m.exec(stdout)?.[1],'desktop handshake')
    const stats=await checkSnapshot(current)
    const opened=await request('revision',{sha:current,id:older},200,{method:'POST',body:'{}',
      headers:{Origin:origin,'Content-Type':'application/json','X-CodeAtlas-Session':stats.serverId}})
    assert.equal(opened.sha,older)
    await checkSnapshot(older)
    assert.equal((await request('status',{})).sha,current)
    assert.deepEqual((await search(current,'text','Current edition')).map(hit=>hit.file),[readme])
    child.stdin.end()
    assert.equal(await Promise.race([closed,pause(5000,'timeout',{ref:false})]),0)
    return stats.lastIndexed
  }catch(error){
    if(stderr)console.error(stderr)
    throw error
  }finally{
    if(child.exitCode===null && child.signalCode===null && !failure)child.kill()
    await closed
  }
}

try{
  mkdirSync(join(repo,'Docs'),{recursive:true})
  git('init','-q','-b','main')
  write(readme,'# Handbook\nArchived edition')
  const older=commit('First edition')
  write(readme,'# Handbook\nCurrent edition')
  write(guide,'# Введение\n![Diagram](diagram.png)')
  write(image,png)
  const current=commit('Add guide')
  write(readme,'CheckoutOnly')
  write(image,'CheckoutOnly')
  write(untracked,'CheckoutOnly')
  const indexed=await run(current,older,'saved')
  assert.equal(await run(current,older,'hit'),indexed)
  assert.equal(git('rev-parse','HEAD'),current)
  console.log('PASS: documentation-only desktop index, search, history, revisions, Git-only content and cache restart')
}finally{
  rmSync(workspace,{recursive:true,force:true,maxRetries:4})
}
