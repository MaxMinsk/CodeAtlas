// Run with node --test tests/drafts.mjs.
import assert from 'node:assert/strict'
import test from 'node:test'
import {githubDrafts, reviewDrafts, draftAccount} from '../wwwroot/reviews.js'

const scope = {repo:'example/code',number:17,head:'head-sha',path:'Assets/Example.cs',accountId:'reviewer'}
const line = {line:12,side:'RIGHT',text:'return value;'}
const reply = {line:12,side:'RIGHT',commentId:42}

function fixture(){
  const entries = new Map()
  const storage = {
    get length(){return entries.size},
    key:index=>[...entries.keys()][index],
    getItem:key=>entries.get(key)??null,
    setItem:(key,value)=>entries.set(key,value),
    removeItem:key=>entries.delete(key)
  }
  const drafts=changes=>githubDrafts({...scope,...changes},()=>storage)
  drafts.storage=()=>storage
  return drafts
}

test('restores edited text in the same scope and clears the stored draft',()=>{
  const drafts=fixture()
  assert.equal(drafts().load(),undefined)
  assert.equal(drafts().save(line,'Unsent text'),true)
  assert.equal(drafts().save(line,'Unsent text after an edit'),true)
  const restored=drafts().load()
  assert.deepEqual(restored.target,line)
  assert.equal(restored.body,'Unsent text after an edit')
  assert.equal(drafts().save(line,''),true)
  assert.equal(drafts().load(),undefined)
})

test('isolates drafts by repository, pull request, head, file, and account',()=>{
  const drafts=fixture()
  drafts().save(line,'Private draft')
  for(const [field,value] of Object.entries({
    repo:'other/repo',number:18,head:'new-head',path:'Assets/Other.cs',accountId:'another-reviewer'
  })){
    assert.equal(drafts({[field]:value}).load(),undefined,field)
  }
  assert.equal(drafts({accountId:''}),null)
  assert.equal(drafts().load().body,'Private draft')
})

test('keeps different lines, sides, and root thread IDs separate',()=>{
  const targets=[line,{...line,line:13},{...line,side:'LEFT'},reply,{...reply,commentId:43}]
  for(const [keptIndex,kept] of targets.entries()){
    const drafts=fixture()
    const store=drafts()
    for(const [index,target] of targets.entries()) store.save(target,'Draft '+index)
    for(const target of targets){
      if(target!==kept)store.save(target,'')
    }
    const restored=store.load()
    assert.deepEqual(restored.target,kept)
    assert.equal(restored.body,'Draft '+keptIndex)
  }
})

test('reports storage denial without throwing or claiming to save',()=>{
  const drafts=githubDrafts(scope,()=>{throw new Error('Storage denied')})
  assert.equal(drafts.load(),undefined)
  assert.equal(drafts.save(reply,'Keep this text in the editor'),false)
  assert.equal(drafts.save(reply,''),false)
})

test('enumerates only this PR and account, keeping previous revisions available for manual review',()=>{
  const drafts=fixture()
  drafts().save(line,'Current')
  drafts({path:'Assets/Other].[file.cs'}).save(reply,'Reply')
  drafts({head:'old'}).save(line,'Previous')
  for(const change of [{repo:'other/repo'},{number:18},{accountId:'other'}])
    drafts(change).save(line,'Private')
  const storage=drafts.storage()
  storage.setItem(storage.key(0).replace('head-sha','broken'),'{')
  const all=reviewDrafts(scope,drafts.storage)
  assert.deepEqual(all.map(d=>d.body).sort(),['Current','Previous','Reply'])
  const previous=all.find(d=>d.head==='old')
  assert.equal(previous.body,'Previous')
  assert.equal(drafts({head:previous.head,path:previous.path}).save(previous.target,''),true)
  assert.equal(drafts().load().body,'Current')
  assert.equal(reviewDrafts(scope,drafts.storage).length,2)
})

test('resumes a specific line or thread when other targets exist at the same location',()=>{
  const store=fixture()()
  store.save(reply,'Reply')
  store.save({...line,side:'LEFT'},'Old side')
  store.save(line,'New side')
  assert.equal(store.load({...line,commentId:0}).body,'New side')
  assert.equal(store.load({...line,side:'LEFT'}).body,'Old side')
  assert.equal(store.load(reply).body,'Reply')
  assert.equal(store.load({...reply,commentId:41}),undefined)
  assert.equal(store.load({...line,line:13}),undefined)
})

test('preserves ownership after switching back to a verified login in the same server session',()=>{
  const drafts=fixture()
  const account=(reviewer,accountId,session='server')=>draftAccount({accountId,reviewer},session,drafts.storage)
  drafts({accountId:account('Alice','one')}).save(line,'Private')
  for(const accountId of [account('Bob','two'),account('Alice','three','new-server'),account(null,'four')])
    assert.equal(drafts({accountId}).load(),undefined)
  assert.equal(drafts({accountId:account('alice','five')}).load().body,'Private')
})

test('verifies writes and removals and identifies quota errors',()=>{
  const drafts=fixture(), store=drafts(), storage=drafts.storage()
  store.save(line,'Original')
  storage.setItem=storage.removeItem=()=>{}
  assert.equal(store.save(line,'Unsaved edit'),false)
  assert.match(store.error,/verify/)
  assert.equal(store.save(line,''),false)
  assert.equal(store.load().body,'Original')
  storage.setItem=()=>{throw Object.assign(Error(),{name:'QuotaExceededError'})}
  assert.equal(store.save(line,'Still unsaved'),false)
  assert.match(store.error,/full/)
})
