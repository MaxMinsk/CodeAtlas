import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {mkdtempSync,writeFileSync,readFileSync,realpathSync,rmSync} from 'node:fs'
import {once} from 'node:events'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {setTimeout as pause} from 'node:timers/promises'
import {orderedProjects} from '../desktop/ui/checkout-activity.js'
import {placeNote} from '../wwwroot/local-anchors.js'
import {patchModel} from '../wwwroot/diff-model.js'

const dir=mkdtempSync(join(realpathSync(tmpdir()),'Atlas worktree '))
const repo=join(dir,'Starfall'),client=join(dir,'agent')
const exe=resolve(process.argv[2]??'bin/Release/net10.0/CodeAtlas.dll')
const env={...Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key))),
  GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(dir,'config'),GIT_AUTHOR_NAME:'Agent',
  GIT_AUTHOR_EMAIL:'agent@example.invalid',GIT_COMMITTER_NAME:'Agent',GIT_COMMITTER_EMAIL:'agent@example.invalid'}
const git=(cwd,...args)=>execFileSync('git',args,{cwd,env,encoding:'utf8',stdio:'pipe'}).trimEnd()
const source='Save Game.cs'
const change=(name,body)=>writeFileSync(join(client,name),body)
const status=()=>git(client,'status','--porcelain=v1')
let server,base,session
async function launch(){
  server=spawn('dotnet',[exe,'--desktop','--repo',client,'--offline','--no-cache','--ref','HEAD'],{env,windowsHide:true})
  server.stderr.pipe(process.stderr)
  let output=''
  server.stdout.on('data',s=>output+=s)
  for(let i=0;i<160;i++){
    if(server.exitCode!==null)throw Error(output)
    base=output.match(/CODEATLAS_READY (http:\/\/127\.0\.0\.1:\d+)/)?.[1]
    if(base){
      const info=await (await fetch(base+'/api/status')).json()
      session=info.stats.serverId
      if(session)return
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
async function call(data,expected=200,auth=session){
  const res=await fetch(base+'/api/local',{method:'POST',headers:{Origin:base,'Content-Type':'application/json','X-CodeAtlas-Session':auth},body:JSON.stringify(data)})
  const text=await res.text()
  assert.equal(res.status,expected,text.slice(0,200))
  return text&&JSON.parse(text)
}
try{
  git(dir,'init','-q','-b','develop',repo)
  writeFileSync(join(repo,'.gitignore'),'ignored.*\n')
  writeFileSync(join(repo,source),'class Game {\n    int Score = 10;\n}\n')
  writeFileSync(join(repo,'Old.md'),'old\n')
  writeFileSync(join(repo,'Removed.md'),'deleted\n')
  git(repo,'add','.')
  git(repo,'commit','-qm','Initial')
  git(repo,'worktree','add','-qb','feature/save-game',client)
  change('Earlier.md','first local commit\n')
  git(client,'add','.')
  git(client,'commit','-qm','Agent checkpoint')
  change(source,'class Game {\n    int Score = 20;\n}\n')
  git(client,'add',source)
  git(client,'mv','Old.md','Moved.md')
  git(client,'rm','-q','Removed.md')
  change(source,'class Game {\n    int Score = 42;\n}\n')
  change('Extra.md','untracked\n')
  change('ignored.md','private\n')
  const before=status()
  const items=JSON.parse(execFileSync('dotnet',[exe,'--checkout-activity',repo],{encoding:'utf8',env}))
  assert.equal(items.length,2)
  const child=items.find(it=>it.branch==='feature/save-game')
  assert.equal(child.count,4)
  assert.equal(items.find(it=>it.branch==='develop').count,0)
  const projects=orderedProjects([{path:items[0].path,name:'Starfall',branch:'origin/develop'}],new Map([[items[0].path,items]]))
  assert.equal(projects.length,2)
  assert.equal(projects.find(p=>p.linked).branch,'HEAD')
  await launch()
  await call({action:'list'},403,'invalid')
  const initial=await call({action:'list'})
  assert.equal((await call({action:'context'})).suggested,'develop')
  assert.equal(initial.branch,'feature/save-game')
  assert.equal(initial.files.length,4)
  assert.equal((await call({action:'count',view:'staged'})).count,initial.files.length)
  assert.equal(initial.files.find(f=>f.status==='renamed').previousPath,'Old.md')
  const context={branch:initial.branch,head:initial.head}
  const search=text=>call({action:'search',text})
  await call({action:'search',text:'Score'},403,'invalid')
  await call({action:'search',text:'   '},400)
  await call({action:'search',text:'Score',view:'staged'},400)
  await call({action:'search',text:'Score',...context,branch:'stale'},409)
  const localHits=await search('sCoRe')
  assert.equal(localHits.head,initial.head)
  assert.equal(localHits.branch,initial.branch)
  assert.deepEqual(localHits.hits.map(h=>[h.file,h.line,h.column,h.text.trim()]),[[source,2,9,'int Score = 42;']])
  assert.equal((await search('untracked')).hits[0].file,'Extra.md')
  assert.equal((await search('private')).hits.length,0)
  assert.equal((await search('deleted')).hits.length,0)
  await call({action:'mark',...context,preview:initial.stamp,worktreeStamp:'stale'},409)
  const file=(path,view='all')=>({action:'file',...context,path,view})
  const since=()=>call({action:'list',view:'reviewed'})
  await call({action:'mark',...context,preview:initial.stamp})
  assert.deepEqual((await since()).files,[])
  change('.gitignore','ignored.*\nExtra.md\n')
  change('Extra.md','ignored content\n')
  assert(!(await since()).files.some(f=>f.path==='Extra.md'))
  await call(file('Extra.md','reviewed'),409)
  change('.gitignore','ignored.*\n')
  change(source,'class Game { int Score = 99; }\n')
  await call({action:'mark',...context,preview:initial.stamp},409)
  change('Extra.md','next version\n')
  change('Removed.md','restored\n')
  const reviewed=await since()
  assert.deepEqual(reviewed.files.map(f=>f.path),['Extra.md','Removed.md',source])
  assert.match((await call(file('Extra.md','reviewed'))).patch,/-untracked\n\+next version/)
  const delta=await call(file(source,'reviewed'))
  assert.match(delta.patch,/-.*42;/)
  assert.doesNotMatch(delta.patch,/-.*10;/)
  assert.match((await call(file('Removed.md','reviewed'))).patch,/\+restored/)
  // File notifications can be delivered in batches after the Git reads complete.
  let pulse=await call({action:'pulse',...context})
  for(let i=0;i<50&&pulse.watching&&initial.version===pulse.version;i++){
    await pause(100)
    pulse=await call({action:'pulse',...context})
  }
  if(pulse.watching)assert.notEqual(initial.version,pulse.version)
  rmSync(join(client,'Removed.md'))
  change('Extra.md','untracked\n')
  change(source,'class Game {\n    int Score = 42;\n}\n')
  assert.equal(status(),before)
  assert.match((await call(file('Extra.md'))).patch,/\+untracked/)
  await call(file('ignored.md'),409)
  await call(file('../Starfall/Old.md'),400)
  assert.match((await call(file('Removed.md'))).patch,/-deleted/)
  assert.match((await call(file(source,'staged'))).patch,/\+.*20;/)
  assert.match((await call(file(source,'unstaged'))).patch,/-.*20;/)
  const branch=await call({action:'list',view:'branch',target:'develop'})
  assert(branch.files.some(f=>f.path==='Earlier.md'))
  const diff=await call(file(source))
  const add={...context,action:'add',path:source,side:'RIGHT',line:2,body:'Use a named constant.',text:'    int Score = 42;',patch:diff.stamp}
  change(source,'class Game {}\n')
  await call(add,409)
  change(source,'class Game {\n    int Score = 42;\n}\n')
  const {added}=await call(add)
  const moved={patch:'@@ -1 +5,2 @@\n+one\n+    int Score = 42;\n',stamp:'different'}
  assert.equal(placeNote(added,moved,patchModel(moved),'all').line,6)
  const ambiguous={...moved,patch:moved.patch.replace('+one','+    int Score = 42;')}
  assert(placeNote(added,ambiguous,patchModel(ambiguous),'all').outdated)
  const scope='studio/starfall#2:revision'
  const point={path:'A.cs',continuous:true,top:1240,left:10,folded:false,full:true,hunks:[1],line:51,previous:false,offset:80}
  await call({action:'review-save',scope,point:{...point,path:'../A.cs'}},400)
  await call({action:'review-save',scope,point})
  const viewedScope='studio/starfall#2'
  const mark={action:'review-viewed',scope:viewedScope,path:source,version:'one'}
  await call({...mark,path:'../A.cs'},400)
  await call({...mark,version:'x'.repeat(513)},400)
  await call(mark)
  await call({...mark,version:'two'})
  await call({action:'review-masks',masks:['x'.repeat(129)]},400)
  await call({action:'review-masks',masks:['*.lock','*.meta']})
  await stop()
  await launch()
  const restored=await call({action:'review-load',scope,viewedScope})
  assert.deepEqual(restored.point,point)
  assert.deepEqual(restored.viewed,[[source,'two']])
  assert.deepEqual((await call({action:'review-load',viewedScope:scope})).viewed,[])
  await call({...mark,version:null})
  assert.deepEqual((await call({action:'review-load',viewedScope})).viewed,[])
  assert.deepEqual(restored.masks,['*.lock','*.meta'])
  assert.equal((await call({action:'review-load',scope:scope+'2'})).point,null)
  assert.equal((await since()).files.length,0)
  await call({action:'forget',...context})
  await call({action:'list',view:'reviewed'},409)
  assert.equal((await call({action:'list'})).notes[0].id,added.id)
  const preview=await call({action:'preview',...context})
  await call({action:'export',preview:'stale',...context},409)
  const out=await call({action:'export',preview:preview.version,...context})
  assert.equal(readFileSync(out.path,'utf8'),preview.text)
  assert(preview.text.includes(add.body)&&preview.text.includes(source+'#L2')&&!preview.text.includes('ignored.md'))
  assert.equal(status(),before)
  await call({action:'resolve',id:added.id,...context})
  await call({action:'preview',...context},409)
  assert((await call({action:'list'})).notes[0].resolved)
  const multi=await call({...add,endLine:3,text:add.text+'\n}'})
  assert((await call({action:'preview',...context})).text.includes(source+'#L2-L3'))
  await call({...context,action:'resolve',id:multi.added.id})
  const codeNote={...context,action:'code-add',path:source,line:2,body:'Explain this constant',text:add.text,sourceSha:context.head}
  await call({...codeNote,path:'../escape'},400)
  await call({...codeNote,sourceSha:'invalid'},400)
  const local=(await call(codeNote)).added
  assert(local.tracking)
  const withRelated=await call({action:'preview',...context})
  assert(withRelated.text.includes('Earlier discussions in these files (2)'))
  assert(withRelated.text.includes(added.id)&&withRelated.text.includes(multi.added.id))
  assert(withRelated.text.indexOf(added.id)<withRelated.text.indexOf(multi.added.id))
  assert(withRelated.text.includes('comments FILE --search TEXT'))
  const threads=async()=> (await call({action:'threads',path:source})).notes
  const current=async()=> (await threads()).find(n=>n.id===local.id)
  change(source,'// moved\nclass Game {\n    int Score = 42;\n}\n')
  assert.equal((await current()).status,'pending')
  change(source,'class Game {\n    int Score = Settings.Score;\n}\n')
  const changed=await current()
  assert.equal(changed.status,'waiting')
  assert.equal((await current()).changedAt,changed.changedAt)
  await call({...context,action:'respond',path:source,id:local.id,body:'Please explain too'})
  assert.equal((await current()).status,'pending')
  git(client,'switch','-c','feature/another')
  await call(add,409)
  assert.equal((await call({action:'list'})).notes.length,0)
  await call({action:'list',view:'reviewed'},409)
  assert((await current()).otherBranch)
  assert.equal((await current()).branch,context.branch)
  const next=await call({action:'list'})
  await call({action:'mark',branch:next.branch,head:next.head,preview:next.stamp})
  git(client,'add','.')
  git(client,'commit','-qm','Finished local work')
  await call({...add,branch:'feature/another'},409)
  assert.equal((await call({action:'list'})).files.length,0)
  assert.equal((await call({action:'count'})).count,0)
  assert.equal((await since()).files.length,0)
  change('Extra.md','committed after review\n')
  git(client,'commit','-qam','Next round')
  const afterCommit=await since()
  assert.deepEqual(afterCommit.files.map(f=>f.path),['Extra.md'])
  const patch=await call({action:'file',branch:next.branch,head:afterCommit.head,view:'reviewed',path:'Extra.md'})
  assert.match(patch.patch,/-untracked\n\+committed after review/)
  await call({action:'forget',branch:next.branch,head:afterCommit.head})
  const complete=await call({action:'list',view:'branch',target:'develop'})
  assert.equal(complete.files.length,5)
  assert.notEqual(complete.head,initial.head)
  assert.equal(readFileSync(out.path,'utf8'),preview.text)
  assert.equal(git(repo,'status','--porcelain'),'')
  change('Binary.dat',Buffer.from('hidden\0token'))
  change('Many.md','match here\n'.repeat(101))
  const limited=await search('match here')
  assert.equal(limited.hits.length,100)
  assert(limited.limited)
  assert(limited.skipped>0)
  assert.equal((await search('hidden')).hits.length,0)
  console.log('PASS linked worktrees, local search, staged/unstaged/branch diffs, private comments, restart and agent export')
}finally{
  await stop()
  rmSync(dir,{recursive:true,force:true})
}
