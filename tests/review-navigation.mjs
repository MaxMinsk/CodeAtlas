import assert from 'node:assert/strict'
import test from 'node:test'
import {reviewNavigation} from '../wwwroot/review-navigation.js'

const path='Feature.cs'
const target='a'.repeat(40)
const base='b'.repeat(40)
const ready={sha:target,ready:true,stats:{serverId:'test'}}
const file={path,lines:['class Feature {}']}
const unavailable=()=>{throw Object.assign(Error('Not retained'),{status:410})}

function fixture(t,states) {
  // Avoid creating the browser's activity heartbeat in a Node process.
  t.mock.method(globalThis,'setInterval',()=>0)
  const calls=[]
  const nav=reviewNavigation({
    params:{id:target,number:42,repo:'example/repo',source:'github'},path,current:()=>true,
    getStatus:()=>({sha:base,stats:{serverId:'test',monitor:{building:true,target:base}}}),
    request:async(route,params)=>{
      calls.push(route)
      if(route==='status'){
        assert.deepEqual(params,{revision:target,sha:target})
        return states.shift()()
      }
      if(route==='revision'){
        assert.equal(params.id,target)
        assert.equal(params.keepSource,true)
        return {sha:target}
      }
      assert.equal(route,'file')
      assert.equal(params.sha,target)
      return file
    }
  })
  return {calls,load:()=>nav.load(()=>{})}
}

test('resident PR is readable while another SHA builds without a second admission',async t=>{
  const {calls,load}=fixture(t,[()=>ready])
  assert.equal(await load(),file)
  assert.deepEqual(calls,['status','file'])
})
test('an evicted PR is admitted once before loading symbols',async t=>{
  const {calls,load}=fixture(t,[unavailable,()=>ready])
  assert.equal(await load(),file)
  assert.deepEqual(calls,['status','revision','status','file'])
})
test('a changed SHA or server never supplies symbols to the old diff',async t=>{
  const a=fixture(t,[()=>({...ready,sha:base}),()=>({...ready,stats:{serverId:'changed'}})])
  await assert.rejects(a.load,/snapshot changed/i)
  await assert.rejects(a.load,/server restarted/i)
  assert.deepEqual(a.calls,['status','status'])
})
