// Run dotnet build -c Release, then node tests/commits.mjs [path/to/CodeAtlas.dll].
import assert from 'node:assert/strict'
import {execFileSync, spawn} from 'node:child_process'
import {once} from 'node:events'
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {createServer} from 'node:net'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as pause} from 'node:timers/promises'

const temp=mkdtempSync(join(tmpdir(),'CodeAtlas commits '))
const repo=join(temp,'repo')
const gitTrace=join(temp,'git-trace.log')
const fullStats=()=>readFileSync(gitTrace,'utf8').split('\n').filter(line=>line.includes('built-in: git diff-tree')&&line.includes('--numstat')).length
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
  function shallowMerge(){
    // Both parents contain the same unrelated files. Walking both sides
    // with --follow used to list "save prefab" as their initial commit.
    const latest=[...changedFiles,['revision.txt',blob('Version 52\n')]]
    const files=[...latest,['side.txt',blob('on side\n')],['Side.cs',blob('public class Side {}\n')]]
    const introduced=commit(tree(files),'New side file',sha)
    env.GIT_AUTHOR_DATE=env.GIT_COMMITTER_DATE='2026-12-17T12:00:00Z'
    const sideTree=tree([...files,['asset.prefab',small]])
    const boundary=commit(sideTree,'save prefab',introduced)
    const main=commit(tree([...latest,['main.txt',small]]),'Work on main',sha)
    const combined=[...files,['asset.prefab',small],['main.txt',small]]
    const joined=commit(tree(combined),'Merge prefab',main,boundary)
    const edit=text=>tree([['Game.cs',blob(text+'\n')],...combined.slice(1)])
    const left=commit(edit('left'),'Left',joined),right=commit(edit('right'),'Right',joined)
    const resolved=commit(edit('resolved'),'Resolve conflict',left,right)
    git(['update-ref','refs/heads/develop',resolved])
    git(['config','log.follow','true'])
    const shallow=join(repo,'.git','shallow')
    writeFileSync(shallow,boundary+'\n')
    return {boundary,introduced,left,resolved,shallow}
  }
  async function localPull(){
    // Advertise only local refs from this fixture. No external protocols are enabled.
    const entries=[...changedFiles,['revision.txt',blob('Version 52\n')],...extra.slice(0,100)]
    const head=commit(tree(entries),'100-file PR',sha)
    git(['update-ref','refs/pull/1/head',head])
    git(['remote','add','origin','https://github.com/Fixture/History.git'])
    await withServer(async request=>{
      git(['remote','set-url','origin',repo])
      const params={repo:'Fixture/History',source:'git',number:1}
      const count=fullStats()
      const review=await request('pull',params)
      assert.equal(review.files.length,100)
      const start=performance.now()
      for(const {path} of review.files.slice(0,10)){
        const file=await request('pull/file',{...params,head,path})
        assert.equal(file.additions,2)
        assert.match(file.patch,/\+one\n\+two/)
      }
      const elapsed=Math.round(performance.now()-start)
      const calls=fullStats()-count
      console.log('Git PR 100 files, read 10 patches in '+elapsed+' ms, '+calls+' full --numstat including details')
      assert.equal(calls,1)
    },[])
  }
  return {sha,root,changed,side,unrelated,merge,shallowMerge,localPull}
}

async function withServer(task,options=['--offline']){
  const probe=createServer().listen(0,'127.0.0.1')
  await once(probe,'listening')
  const {port}=probe.address()
  await new Promise(resolve=>probe.close(resolve))
  const child=spawn('dotnet',[atlas,'--repo',repo,'--port',port,...options,'--text-only','--no-cache'],
    {env:{...env,GIT_TRACE:gitTrace},windowsHide:true})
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
  const {sha,root,changed,side,unrelated,merge,shallowMerge,localPull}=fixture()
  await localPull()
  await withServer(async request=>{
    const first=await request('history')
    const second=await request('history',{offset:50})
    assert.equal(first.length,50)
    assert.equal(first[0].message,'History 52')
    assert(sha.startsWith(first[0].sha))
    assert.equal(first[0].fullSha,sha)
    const history=[...first,...second]
    const parents=new Map(execFileSync('git',['rev-list','--parents',sha],{cwd:repo,env,encoding:'utf8'})
      .trim().split(/\r?\n/).map(line=>{const [id,...ids]=line.split(' ');return [id,ids]}))
    for(const [i,entry] of history.entries()){
      assert.deepEqual(entry.parents,parents.get(entry.fullSha))
      for(const parent of entry.parents)assert(history.findIndex(r=>r.fullSha===parent)>i)
    }
    assert.equal(history.find(r=>r.fullSha===merge).parents.length,2)
    assert.equal((await request('history',{q:'History'}))[0].parents,null)
    assert.equal(second.length,7)
    assert.equal(new Set([...first,...second].map(commit=>commit.sha)).size,57)
    assert.deepEqual(await request('history',{offset:57}),[])
    assert.deepEqual((await request('history',{path:'revision.txt',offset:50})).map(c=>c.message),['History 2','History 1','History 0'])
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

    const startCount=fullStats()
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
    assert.equal(fullStats()-startCount,1,'Reuse the same range for rename, binary and truncated patch')

    const initial=await request('commit',{id:root})
    assert.equal(initial.parent,null)
    assert.equal(initial.boundary,false)
    assert(initial.files.every(file=>file.status==='added'))
    assert.match((await request('commit/file',{id:root,path:unusual})).patch,/^@@ -0,0 \+1,2 @@/m)
    const merged=await request('commit',{id:merge})
    assert.equal(merged.parent,changed)
    assert.deepEqual(merged.files,[])
    const sideCount=fullStats()
    const [sideDetails,distantFile]=await Promise.all([
      request('commit',{id:side}), request('commit/file',{id:side,path:'extra-519.txt'})
    ])
    assert.equal(sideDetails.files.length,500)
    assert.equal(sideDetails.truncated,true)
    assert.equal(distantFile.additions,2)
    assert.equal(fullStats()-sideCount,1,'A direct patch past the UI limit should use the cached map')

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
  const {boundary,introduced,left,resolved,shallow}=shallowMerge()
  await withServer(async request=>{
    const live=path=>request('file-history',{path,stream:true})
    for(const path of [unusual,'after.txt']){
      const rows=await live(path)
      assert.deepEqual(rows.pop(),{more:false})
      assert.deepEqual(rows.map(row=>row.item.sha),[changed,root])
      assert.deepEqual((await live(path))[0].items.map(v=>v.sha),[changed,root])
      const diff=await request('file-history/diff',{to:rows[0].item.key})
      assert.equal(diff.before,root)
      assert.equal(diff.file.status,path===unusual?'modified':'renamed')
    }
    const game=await request('file-history',{path:'Game.cs'})
    assert.equal(game.items[0].sha,resolved)
    assert.equal(game.items[0].parent,left)
    assert.equal(game.items.at(-1).sha,root)
    assert(!game.items.some(v=>v.sha===boundary))
    const patch=await request('file-history/diff',{to:game.items[0].key})
    assert.match(patch.file.patch,/-left\n\+resolved/)
    const partial=await request('file-history',{path:'side.txt'})
    assert.deepEqual(partial.items,[])
    assert.equal(partial.boundary,boundary)
    assert.deepEqual(await live('side.txt'),[{more:false,boundary}])
    assert.deepEqual(await request('history',{path:'side.txt'}),[])
    assert.deepEqual((await request('history',{path:'after.txt'})).map(v=>v.message),['Second title'])
    assert.equal((await request('history',{q:'save prefab'}))[0].message,'save prefab')
    assert.equal((await request('history')).find(r=>r.fullSha===boundary)?.boundary,true)
    const before=fullStats()
    const [blame]=await request('blame',{path:'Side.cs'})
    assert.equal(blame.fullSha,boundary)
    const edge=await request('commit',{id:blame.sha})
    assert.equal(edge.message,'save prefab')
    assert.equal(edge.boundary,true)
    assert.deepEqual(edge.files,[])
    await request('commit/file',{id:boundary,path:'side.txt'},409)
    assert.equal(fullStats(),before,'Never compare a shallow commit with an empty tree')
    // Removing the shallow marker simulates deepening the clone at the same tip.
    rmSync(shallow)
    assert.equal((await live('side.txt'))[0].item.sha,introduced)
    const restored=await request('commit',{id:boundary})
    assert.equal(restored.boundary,false)
    assert.equal(restored.parent,introduced)
    assert.deepEqual(restored.files.map(f=>f.path),['asset.prefab'])
    assert.deepEqual((await request('history',{path:'side.txt'})).map(v=>v.message),['New side file'])
  })
  console.log('PASS unrelated shallow merge, conflict resolution, true boundary and deepening at the same tip')
}finally{
  rmSync(temp,{recursive:true,force:true,maxRetries:3})
}
