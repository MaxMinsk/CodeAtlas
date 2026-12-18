// Run with node --test tests/drafts.mjs.
import assert from 'node:assert/strict'
import test from 'node:test'
import {githubDrafts} from '../wwwroot/reviews.js'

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
  return changes=>githubDrafts({...scope,...changes},()=>storage)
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
