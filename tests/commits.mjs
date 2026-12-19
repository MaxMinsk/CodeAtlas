// Run dotnet build -c Release, then node tests/commits.mjs [path/to/CodeAtlas.dll].
import assert from 'node:assert/strict'
import {execFileSync, spawn} from 'node:child_process'
import {once} from 'node:events'
import {mkdirSync, mkdtempSync, rmSync} from 'node:fs'
import {createServer} from 'node:net'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as pause} from 'node:timers/promises'

const temp=mkdtempSync(join(tmpdir(),'CodeAtlas commits '))
const repo=join(temp,'repo')
const atlas=process.argv[2]??'bin/Release/net10.0/CodeAtlas.dll'
const env={...Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key))),
  GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(temp,'gitconfig'),GIT_ALLOW_PROTOCOL:'file',
  GIT_AUTHOR_NAME:'Mía Chen',GIT_AUTHOR_EMAIL:'fixture@example.invalid',
  GIT_AUTHOR_DATE:'2026-12-16T12:00:00Z',GIT_COMMITTER_NAME:'Mía Chen',
  GIT_COMMITTER_EMAIL:'fixture@example.invalid',GIT_COMMITTER_DATE:'2026-12-16T12:00:00Z'}

const unusual=':(glob)* line\tname\nfile.cs'
function fixture(){
  mkdirSync(repo)
  const git=(args,input)=>execFileSync('git',args,{cwd:repo,env,input,encoding:'utf8',stdio:'pipe'}).trim()
  const blob=value=>git(['hash-object','-w','--stdin'],value)
  const tree=entries=>git(['mktree','-z'],entries.map(([path,hash])=>`100644 blob ${hash}\t${path}\0`).join(''))
  const commit=(hash,message,...parents)=>git(['commit-tree',hash,...parents.flatMap(parent=>['-p',parent])],message+'\n')
  git(['init','-q','-b','develop','--object-format=sha1'])
  // Build trees directly so the same path fixture works on Windows.
  const small=blob('one\ntwo\n')
  const large=blob('more text than before\n'.repeat(10_000))
  const binary=blob(Buffer.from([1,0,2,3]))
  const original=[['Game.cs',blob('public class Game { }\n')],['before.txt',small],
    [unusual,small],['removed.txt',blob('remove this\n')]]
  const originalTree=tree(original)
  const root=commit(originalTree,'Root title\n\nRoot body')
  const changedFiles=[original[0],['after.txt',small],[unusual,large],['binary.dat',binary]]
  const changedTree=tree(changedFiles)
  const changed=commit(changedTree,'Second title\n\nSecond body',root)
  const extra=Array.from({length:520},(_,i)=>[`extra-${String(i).padStart(3,'0')}.txt`,small])
  const side=commit(tree([...original,...extra]),'Add a large set of files',root)
  const unrelated=commit(originalTree,'Unrelated')
  const merge=commit(changedTree,'Merge title',changed,side)
  let sha=merge
  for(let i=0;i<53;i++)sha=commit(tree([...changedFiles,['revision.txt',blob('Version '+i+'\n')]]),'History '+i,sha)
  git(['update-ref','refs/heads/develop',sha])
  return {sha,root,changed,side,unrelated,merge}
}

async function withServer(task){
  const probe=createServer().listen(0,'127.0.0.1')
  await once(probe,'listening')
  const {port}=probe.address()
  await new Promise(resolve=>probe.close(resolve))
  const child=spawn('dotnet',[atlas,'--repo',repo,'--port',port,'--offline','--text-only','--no-cache'],
    {env,windowsHide:true})
  const exited=once(child,'exit')
  let log=''
  for(const stream of [child.stdout,child.stderr])stream.on('data',chunk=>log+=chunk)
  async function request(route,params={},expected=200){
    const url=`http://127.0.0.1:${port}/api/${route}?${new URLSearchParams(params)}`
    const response=await fetch(url,{signal:AbortSignal.timeout(10000)})
    const body=response.headers.get('content-type')?.includes('application/x-ndjson')
      ?(await response.text()).trim().split('\n').map(line=>JSON.parse(line)):await response.json()
    assert.equal(response.status,expected,route+' '+JSON.stringify(body))
    return body
  }
  try{
    for(let attempt=0;attempt<200;attempt++){
      if(child.exitCode!==null)throw Error(log)
      let state
      try{state=await request('status')}catch(error){
        if(error.cause?.code!=='ECONNREFUSED')throw error
      }
      if(state?.ready)return await task((route,params,expected)=>request(route,{sha:state.sha,...params},expected))
      await pause(50)
    }
    throw Error('Indexing timed out.\n'+log)
  }finally{
    if(child.exitCode===null && child.signalCode===null)child.kill()
    await exited
  }
}

try{
  const {sha,root,changed,side,unrelated,merge}=fixture()
  await withServer(async request=>{
    const first=await request('history')
    const second=await request('history',{offset:50})
    assert.equal(first.length,50)
    assert.equal(first[0].message,'History 52')
    assert(sha.startsWith(first[0].sha))
    assert.equal(second.length,7)
    assert.equal(new Set([...first,...second].map(commit=>commit.sha)).size,57)
    assert.deepEqual(await request('history',{offset:57}),[])
    assert.deepEqual((await request('history',{path:unusual})).map(commit=>commit.message),['Second title','Root title'])
    assert.deepEqual((await request('history',{q:'SECOND BODY',author:'chen'})).map(r=>r.message),['Second title'])
    assert.deepEqual(await request('history',{q:'.*'}),[])
    assert.deepEqual(await request('history',{author:'unlisted'}),[])
    await request('history',{q:'x'.repeat(201)},400)
    await request('history',{offset:-1},400)
    await request('history',{sha:root},409)

    const versions=async path=>(await request('file-history',{path})).items
    const diff=(to,from)=>request('file-history/diff',{to:to.key,...(from?{from:from.key}:{})})
    const latest=await request('file-history',{path:'revision.txt'})
    const earlier=await request('file-history',{path:'revision.txt',offset:50})
    assert(latest.more&&!earlier.more)
    assert.equal(latest.items.length,50)
    assert.deepEqual(earlier.items.map(v=>v.message),['History 2','History 1','History 0'])
    const distant=await diff(latest.items[0],earlier.items[2])
    assert.match(distant.file.patch,/-Version 0\n\+Version 52/)
    const names=await versions('after.txt')
    // The live stream and a repeated, cached read must have identical
    // ordering and paths. Each opening gets fresh comparison handles.
    for(const [path,offset,expected,more] of [
      ['revision.txt',0,latest.items,true],['revision.txt',50,earlier.items,false],
      ['after.txt',0,names,false],['missing.cs',0,[],false]
    ]){
      const read=()=>request('file-history',{path,offset,stream:true})
      const live=await read(),cached=await read()
      assert.deepEqual(live.pop(),{more})
      assert.equal(cached.length,1)
      assert.equal(cached[0].more,more)
      const withoutKeys=items=>items.map(({key,...item})=>item)
      assert.deepEqual(withoutKeys(live.map(row=>row.item)),withoutKeys(expected))
      assert.deepEqual(withoutKeys(cached[0].items),withoutKeys(expected))
      if(expected.length)assert.notEqual(cached[0].items[0].key,live[0].item.key)
      if(path==='after.txt')assert.equal((await diff(...cached[0].items)).file.previousPath,'before.txt')
    }
    console.log('PASS streamed and cached history, pagination, empty history and renames')
    assert.deepEqual(names.map(v=>[v.sha,v.path]),[[changed,'after.txt'],[root,'before.txt']])
    assert.equal((await diff(names[0],names[1])).file.previousPath,'before.txt')
    assert.equal((await diff(names[1],names[0])).file.previousPath,'after.txt')
    assert.equal((await diff(names[1],names[1])).file.status,'unchanged')
    const initialText=await diff(names[1])
    assert.equal(initialText.before,null)
    assert.deepEqual(initialText.comparison.after,['one','two'])
    const [removed,created]=await versions('removed.txt')
    assert.equal((await diff(removed)).file.status,'removed')
    assert.equal((await diff(created,removed)).file.status,'added')
    assert.equal((await diff((await versions('binary.dat'))[0])).file.binary,true)
    assert.equal((await diff((await versions(unusual))[0])).file.truncated,true)
    assert.deepEqual(await versions('missing.cs'),[])
    await request('file-history',{path:'../test'},400)
    await request('file-history',{path:'Game.cs',offset:-1},400)
    await request('file-history/diff',{to:'00000000-0000-0000-0000-000000000000'},409)

    const details=await request('commit',{id:changed.slice(0,7)})
    assert.equal(details.sha,changed)
    assert.equal(details.parent,root)
    assert.equal(details.author,'Mía Chen')
    assert.equal(details.date,'2026-12-16')
    assert.equal(details.message,'Second title\n\nSecond body')
    assert.deepEqual(Object.fromEntries(details.files.map(file=>[file.path,file.status])),{
      'after.txt':'renamed','removed.txt':'removed','binary.dat':'added',[unusual]:'modified'})
    const rename=await request('commit/file',{id:changed,path:'after.txt'})
    assert.equal(rename.previousPath,'before.txt')
    assert.match(rename.patch,/rename to after\.txt/)
    const binary=await request('commit/file',{id:changed,path:'binary.dat'})
    assert.equal(binary.binary,true)
    assert.equal(binary.patch,null)
    const limited=await request('commit/file',{id:changed,path:unusual})
    assert.equal(limited.additions,10_000)
    assert.equal(limited.deletions,2)
    assert.equal(limited.truncated,true)
    assert(limited.patch.length<=128*1024)
    assert.match(limited.patch,/^@@ -1,2 \+1,10000 @@/m)

    const initial=await request('commit',{id:root})
    assert.equal(initial.parent,null)
    assert(initial.files.every(file=>file.status==='added'))
    assert.match((await request('commit/file',{id:root,path:unusual})).patch,/^@@ -0,0 \+1,2 @@/m)
    const merged=await request('commit',{id:merge})
    assert.equal(merged.parent,changed)
    assert.deepEqual(merged.files,[])
    const sideDetails=await request('commit',{id:side})
    assert.equal(sideDetails.files.length,500)
    assert.equal(sideDetails.truncated,true)
    assert.equal((await request('commit/file',{id:side,path:'extra-519.txt'})).additions,2)

    const blame=await request('blame',{path:'Game.cs'})
    assert.equal(blame[0].authorTime,Date.parse(env.GIT_AUTHOR_DATE)/1000)
    assert.equal(blame[0].date,'16 Dec')
    assert.equal((await request('commit',{id:blame[0].sha})).sha,root)
    await request('commit',{id:unrelated},404)
    await request('commit',{id:'--help'},400)
    await request('commit/file',{id:root,path:'missing.cs'},404)
    await request('commit/file',{id:root,path:'../Game.cs'},400)
  })
  console.log('PASS: commit history, snapshot scope, blame IDs, merge and root commits, renames, binary files, unusual paths and diff limits')
}finally{
  rmSync(temp,{recursive:true,force:true,maxRetries:3})
}
