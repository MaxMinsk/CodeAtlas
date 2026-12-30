import assert from 'node:assert/strict'
import test from 'node:test'
import {reviewMarks,reviewVersions} from '../wwwroot/review-marks.js'
import {reviewWorkspace} from '../wwwroot/review-workspace.js'

const head='a'.repeat(40),next='b'.repeat(40)
const scope=['github','Studio/Project#9','noah']
const file={path:'Assets/Private.cs',status:'modified',additions:1,deletions:1,patch:'@@ -1 +1 @@\n-old\n+new'}
const other={...file,path:'Other.cs'}
const stats={repositoryKey:'id',previousRepositoryKey:'old'}
const options={stats,scope,head,warn:()=>assert.fail('Unexpected storage warning')}
const key=id=>'atlas.review.'+JSON.stringify([id,...scope])
function fixture(){
  const values=new Map()
  const storage=()=>({getItem:k=>values.get(k)??null,setItem:(k,v)=>values.set(k,v)})
  async function open(files,head,overrides={}){
    const ids=await reviewVersions(overrides.scope?.[0]||'github',{files,headSha:head,baseSha:overrides.base})
    return reviewMarks({...options,head,ids,...overrides},storage)
  }
  return {open,values}
}

test('only explicitly viewed versions follow pushes, with no diff text or paths in storage',async()=>{
  const {open,values}=fixture()
  const first=await open([file,other],head)
  first.toggle(file.path)
  first.toggle(other.path)
  assert.doesNotMatch(values.get(key('id')),/Private|Other|@@|new/)
  const changed={...file,patch:file.patch.replace('+new','+different')}
  const added={...file,path:'New.cs'}
  const second=await open([other,added,changed],next)
  assert.deepEqual([...second.viewed],[other.path])
  assert.deepEqual([...second.updated],[file.path])
  second.toggle(added.path)
  const third=await open([changed,added],next)
  assert.deepEqual([...third.updated],[file.path])
  third.toggle(file.path)
  assert.equal(third.updated.size,0)
  assert((await open([changed],head)).viewed.has(file.path))
  third.toggle(file.path)
  assert.equal((await open([file],next)).updated.size,0)
})

test('new comparison, rename metadata or blob can change even with identical line counts',async()=>{
  const {open}=fixture()
  const original={...file,contentId:head}
  const first=await open([original],head)
  first.toggle(file.path)
  for(const diff of [{contentId:next},{previousPath:'Old.cs'},{status:'renamed'},{patch:file.patch+'\n '}])
    assert((await open([{...original,...diff}],head)).updated.has(file.path))
  for(const identity of [{scope:['github',scope[1],'mia']},{scope:['github','Studio/Project#8','noah']},
    {scope:['github','Other/Project#9','noah']},{scope:['git',scope[1],'noah']},{stats:{repositoryKey:'other'}}])
    assert.equal((await open([original],head,identity)).viewed.size,0)
})

test('unverifiable patches stay local to a revision and Git metadata survives lazy loading',async()=>{
  for(const unavailable of [{binary:true},{truncated:true},{patch:null}]){
    const {open}=fixture()
    const files=[{...file,...unavailable}]
    const initial=await open(files,head)
    initial.toggle(file.path)
    assert.equal((await open(files,head)).viewed.size,1)
    assert.equal((await open(files,head,{base:next})).viewed.size,0)
    assert.equal((await open(files,next)).viewed.size,0)
    assert((await open(files,next)).reset)
  }
  const {open}=fixture()
  const git={scope:['git','Studio/Project#9',null]}
  const summary={...file,patch:null,contentId:':100644 100644 '+head+' '+next+' M'}
  const first=await open([summary],head,git)
  first.toggle(file.path)
  assert((await open([{...summary,patch:file.patch}],next,git)).viewed.has(file.path))
  const mode={...summary,contentId:summary.contentId.replace('100644','100755')}
  assert((await open([mode],next,git)).updated.has(file.path))
})

test('legacy marks migrate only at the recorded head and damaged storage is optional',async()=>{
  const {open,values}=fixture()
  values.set(key('old'),JSON.stringify({head,paths:[file.path,'Missing.cs']}))
  assert.equal((await open([file],next)).viewed.size,0)
  assert.equal((await open([file],head)).viewed.size,1)
  assert.equal((await open([file],next)).viewed.size,1)
  for(const invalid of ['invalid','{"versions":[false,{},["wrong"]]}']){
    values.set(key('id'),invalid)
    assert.equal((await open([file],next)).viewed.size,0)
  }
})

test('workspace loads wait for writes and rapid toggles stay ordered across revisions',async()=>{
  const calls=[]
  const workspace=reviewWorkspace(async(route,params,body)=>{
    calls.push(body)
    if(body.version==='failed')throw Error('failed')
    return {viewed:[]}
  })
  workspace.save('first',{path:file.path})
  const failure=workspace.viewed('pull','key','failed')
  const saved=workspace.viewed('pull','key',null)
  const load=await workspace.load('second','pull')
  assert.deepEqual(load.viewed,[])
  assert.equal(await failure,false)
  assert.equal(await saved,true)
  assert.deepEqual(calls.map(c=>c.action),['review-save','review-viewed','review-viewed','review-load'])
  assert.equal(calls.at(-1).viewedScope,'pull')
})
