// Run dotnet build -c Release, then node tests/markdown-assets.mjs [path/to/CodeAtlas.dll].
import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {once} from 'node:events'
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {createServer as createHttpServer} from 'node:http'
import {createServer} from 'node:net'
import {tmpdir} from 'node:os'
import {dirname,join,resolve} from 'node:path'
import {setTimeout as pause} from 'node:timers/promises'

const dll=resolve(process.argv[2]??'bin/Release/net10.0/CodeAtlas.dll')
const repo=mkdtempSync(join(tmpdir(),'CodeAtlas Markdown images '))
const env={...Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key))),
  GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(repo,'.gitconfig'),GIT_ALLOW_PROTOCOL:'file',
  GIT_AUTHOR_NAME:'Fixture',GIT_AUTHOR_EMAIL:'fixture@example.invalid',
  GIT_COMMITTER_NAME:'Fixture',GIT_COMMITTER_EMAIL:'fixture@example.invalid'}
const git=(args,input)=>execFileSync('git',args,{cwd:repo,env,input,encoding:'utf8',stdio:'pipe'}).trim()
const commit=message=>{git(['commit','-qm',message]);return git(['rev-parse','HEAD'])}
function write(path,bytes){mkdirSync(dirname(join(repo,path)),{recursive:true});writeFileSync(join(repo,path),bytes)}
const red=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg==','base64')
const blue=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGNkYPjPwMDAxAAGAAsfAQMU4wsAAAAAAElFTkSuQmCC','base64')
const raster={
  'sample.gif':['image/gif','R0lGODdhAgACAIEAAP8AAAAAAAAAAAAAACwAAAAAAgACAAAIBgABCAQQEAA7'],
  'sample.JPEG':['image/jpeg','/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAACAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABgf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCLAGVxf//Z'],
  'lossy.webp':['image/webp','UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoCAAIAAUAmJaACdLoB+AADsAD+8ut//NgVzXPv9//S4P0uD9Lg/9KQAAA='],
  'lossless.webp':['image/webp','UklGRiAAAABXRUJQVlA4TBQAAAAvAUAAEAdQgVQIIAAKmgLGiIj+Bw=='],
  'alpha.webp':['image/webp','UklGRkQAAABXRUJQVlA4WAoAAAAQAAAAAQAAAQAAQUxQSAUAAAAAgICAgABWUDggGAAAADABAJ0BKgIAAgABQCYlpAADcAD+/SBQAA==']
}

let child,closed,log=''
try{
  git(['init','-q','-b','main'])
  // The Git timestamp for year 10000 is outside DateTimeOffset's range.
  write('Docs/Marker.cs','public class Marker {}\n')
  git(['add','Docs/Marker.cs'])
  const oddDate=git(['hash-object','-w','-t','commit','--stdin'],
    'tree '+git(['write-tree'])+'\nauthor Legacy <test@example.invalid> 253402300800 +0000\n'+
    'committer Fixture <test@example.invalid> 1700000000 +0000\n\nOld import\n')
  git(['update-ref','refs/heads/main',oddDate])
  write('Docs/README.md','# Document')
  write('Docs/More.MARKDOWN','# Second document')
  write('outside.md','# Excluded by scope')
  write('outside.asmdef','{"name":"Excluded"}')
  write('Docs/Historical.asmdef','{"name":"Historical"}')
  write('Docs/Marker.cs','public class Marker {}\npublic class Other {}\n')
  const picture='Docs/diagram café #1.png'
  write(picture,red)
  write('Docs/picture-dir.png/inside.png',red)
  write('outside.png',red)
  write('Docs/excluded.png',red)
  write('Docs/forged.png','<!doctype html><script>alert(1)</script>')
  write('Docs/foreign.png',Buffer.from(raster['sample.gif'][1],'base64'))
  write('Docs/active.svg','<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
  write('Docs/large.png',Buffer.alloc(1025))
  write('Docs/pointer.png','version https://git-lfs.github.com/spec/v1\noid sha256:'+'1'.repeat(64)+'\nsize 123\n')
  const huge=Buffer.from(red)
  huge.writeUInt32BE(100000,16)
  write('Docs/huge-canvas.png',huge)
  for(const [name,[,base64]] of Object.entries(raster))write('Docs/'+name,Buffer.from(base64,'base64'))
  git(['add','-A'])
  const link=git(['hash-object','-w','--stdin'],'diagram café #1.png')
  git(['update-index','--add','--cacheinfo','120000,'+link+',Docs/link.png'])
  const older=commit('Historical Markdown image')
  git(['rm','-q','--','Docs/Historical.asmdef'])
  write('Docs/Current.ASMDEF','{"name":"Current"}')
  git(['add','--','Docs/Current.ASMDEF'])
  write(picture,blue)
  git(['add','--',picture])
  const current=commit('Current Markdown image')
  write(picture,'uncommitted replacement')
  write('Docs/untracked.png',red)

  const probe=createServer().listen(0,'127.0.0.1')
  await once(probe,'listening')
  const {port}=probe.address()
  await new Promise(done=>probe.close(done))
  const base='http://127.0.0.1:'+port
  child=spawn('dotnet',[dll,'--repo',repo,'--ref','main','--offline','--no-cache','--max-kib','1',
    '--include','Docs','--exclude','Docs/excluded.png','--port',String(port)],{env,windowsHide:true})
  closed=once(child,'close')
  for(const stream of [child.stdout,child.stderr])stream.on('data',chunk=>log+=chunk)

  const request=(route,query={},init={})=>fetch(base+'/api/'+route+'?'+new URLSearchParams(query),{
    signal:AbortSignal.timeout(10000),...init
  })
  async function ready(sha,review){
    for(let attempt=0;attempt<200;attempt++){
      if(child.exitCode!==null)throw Error('CodeAtlas exited early')
      try{
        const response=await request('status',review?{revision:sha}:{})
        if(response.ok){
          const status=await response.json()
          assert(!status.stats.error,status.stats.error)
          if(status.ready && status.sha===sha)return status
        }
      }catch(error){if(error.cause?.code!=='ECONNREFUSED')throw error}
      await pause(50)
    }
    throw Error('Timed out waiting for '+sha)
  }
  const initial=await ready(current,false)
  assert.deepEqual(await (await request('documents',{sha:current})).json(),['Docs/Current.ASMDEF','Docs/More.MARKDOWN','Docs/README.md'])
  assert.equal((await request('documents',{sha:older})).status,409)
  assert.deepEqual(await (await request('search',{sha:current,q:'outside',scope:'files'})).json(),[])
  assert.deepEqual(await (await request('markdown',{sha:current})).json(),['Docs/More.MARKDOWN','Docs/README.md'])
  assert.equal((await request('markdown',{sha:older})).status,409)
  assert.equal((await (await request('file',{sha:current,path:'Docs/README.md'})).json()).lines[0],'# Document')
  async function image(sha,path,status,type,expected){
    const response=await request('markdown-image',{sha,path})
    assert.equal(response.status,status,path)
    if(status===200){
      assert.equal(response.headers.get('content-type'),type)
      assert.equal(response.headers.get('x-content-type-options'),'nosniff')
      assert.equal(response.headers.get('cross-origin-resource-policy'),'same-origin')
      assert.match(response.headers.get('content-security-policy'),/sandbox/)
      assert.deepEqual(Buffer.from(await response.arrayBuffer()),expected)
    }else assert.equal((await response.arrayBuffer()).byteLength,0)
  }
  const blame=await request('blame',{sha:current,path:'Docs/Marker.cs'})
  assert.equal(blame.status,200)
  const [legacy,normal]=await blame.json()
  assert.equal(legacy.fullSha,oddDate)
  assert.equal(legacy.author,'Legacy')
  // Some Git builds clamp the timestamp before exposing it in porcelain.
  const rawTime=Number(git(['blame','--line-porcelain',current,'--','Docs/Marker.cs']).match(/^author-time (.*)$/m)[1])
  const valid=rawTime>=-62135596800&&rawTime<=253402300799
  assert.equal(legacy.authorTime,valid?rawTime:0)
  assert.equal(Boolean(legacy.date),valid)
  assert.equal(normal.author,'Fixture')
  assert(normal.authorTime>0 && normal.date)
  for(const path of ['Docs/link.png','Docs/../README.md','Docs/\\README.md','Docs//README.md','Docs/README.md\0']){
    assert.equal((await request('file',{sha:current,path})).status,404)
  }
  await image(current,picture,200,'image/png',blue)
  for(const [name,[mime,base64]] of Object.entries(raster))await image(current,'Docs/'+name,200,mime,Buffer.from(base64,'base64'))
  for(const path of ['Docs/forged.png','Docs/foreign.png','Docs/active.svg','Docs/pointer.png'])await image(current,path,415)
  for(const path of ['Docs/large.png','Docs/huge-canvas.png'])await image(current,path,413)
  for(const path of ['Docs/link.png','outside.png','Docs/excluded.png','Docs/untracked.png','Docs/picture-dir.png',
    '/'+picture,'../'+picture,'Docs//missing.png','Docs\\missing.png','Docs/../outside.png','C:/Docs/diagram.png','Docs/new\0.png'])
    await image(current,path,404)
  await image(older,picture,409)
  await image('0'.repeat(current.length),picture,409)
  await image('HEAD',picture,409)

  const open=await request('revision',{sha:current,id:older},{method:'POST',body:'{}',headers:{Origin:base,
    'Content-Type':'application/json','X-CodeAtlas-Session':initial.stats.serverId}})
  assert.equal(open.status,200)
  await ready(older,true)
  assert.deepEqual(await (await request('documents',{sha:older})).json(),['Docs/Historical.asmdef','Docs/More.MARKDOWN','Docs/README.md'])
  assert.deepEqual(await (await request('search',{sha:older,q:'Current.asmdef',scope:'all'})).json(),[])
  assert.equal((await (await request('file',{sha:older,path:'Docs/Historical.asmdef'})).json()).lines[0],'{"name":"Historical"}')
  await image(older,picture,200,'image/png',red)
  await image(current,picture,200,'image/png',blue)
  assert.equal(git(['rev-parse','HEAD']),current)
  let remoteRequests=0
  const promisor=createHttpServer((_,response)=>{remoteRequests++;response.writeHead(404).end()}).listen(0,'127.0.0.1')
  await once(promisor,'listening')
  try{
    git(['remote','add','origin','http://127.0.0.1:'+promisor.address().port+'/repo.git'])
    git(['config','remote.origin.promisor','true'])
    git(['config','remote.origin.partialclonefilter','blob:none'])
    const missing=git(['rev-parse',current+':Docs/lossy.webp'])
    rmSync(join(repo,'.git','objects',missing.slice(0,2),missing.slice(2)))
    const result=await request('markdown-image',{sha:current,path:'Docs/lossy.webp'})
    assert([404,502].includes(result.status),'A missing local object cannot be served')
    assert.equal(remoteRequests,0,'The image endpoint must never contact a promisor remote')
  }finally{await new Promise(done=>promisor.close(done))}
  console.log('PASS: raster formats and MIME guards, size limits, selected revisions, scope and Git-only data')
}catch(error){
  console.error(log)
  throw error
}finally{
  if(child && child.exitCode===null && child.signalCode===null)child.kill()
  if(closed)await closed
  rmSync(repo,{force:true,recursive:true,maxRetries:4})
}
