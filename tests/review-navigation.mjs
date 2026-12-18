import assert from 'node:assert/strict'
import test from 'node:test'
import {indexLabel,reviewNavigation,reviewQueue} from '../wwwroot/review-navigation.js'
import {reviewCache,mergeReview} from '../wwwroot/review-cache.js'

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
  return {calls,load:(report=()=>{})=>nav.load(report)}
}

test('resident PR is readable while another SHA builds without a second admission',async t=>{
  const {calls,load}=fixture(t,[()=>ready])
  assert.equal(await load(),file)
  assert.deepEqual(calls,['status','file'])
})
test('returning to an indexing PR keeps its progress during reattachment',async t=>{
  const messages=[]
  const monitor={items:[{sha:base,state:'indexing',progress:2},{sha:target,state:'indexing',progress:64}]}
  const {calls,load}=fixture(t,[()=>({ready:false,stats:{serverId:'test',monitor}}),()=>ready])
  assert.equal(await load(message=>messages.push(message)),file)
  assert.deepEqual(calls,['status','revision','status','file'])
  assert.deepEqual(messages,['Indexing 64%'])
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
test('files share one admission while pending and release only the previous selection',async()=>{
  const sent=[]
  const queue=reviewQueue(async(route,params,body,signal)=>{
    sent.push({route,params,signal})
    return {sha:params.id}
  },'viewer')
  const a={id:target,keepSource:true}
  await Promise.all([queue.prepare(a),queue.prepare(a)])
  await queue.prepare(a)
  assert.equal(sent.length,1)
  await queue.prepare({...a,id:base})
  assert(sent[0].signal.aborted)
  assert.equal(sent[1].route,'revision/release')
  assert.deepEqual(sent[1].params,{id:target,client:'viewer',order:1})
  assert.equal(sent[2].params.order,2)
  await queue.prepare({id:base})
  assert.equal(sent[3].params.order,3)
  assert(!sent[3].params.keepSource)
  queue.release()
  assert.deepEqual(sent[4].params,{id:base,client:'viewer',order:2})
  assert.equal(indexLabel({state:'queued',position:2}),'Queued · 2')
})
test('a failed admission can retry and an evicted one can be admitted again',async()=>{
  let count=0
  const queue=reviewQueue(async route=>{
    if(route==='revision'&&++count===1)throw Error('Retry')
  },'viewer')
  const a={id:target,keepSource:true}
  await assert.rejects(queue.prepare(a),/Retry/)
  await queue.prepare(a)
  queue.forget(target)
  await queue.prepare(a)
  assert.equal(count,3)
})
test('delayed speculative navigation cannot supersede an explicit Open in code',async()=>{
  const sent=[]
  const queue=reviewQueue(async(route,params)=>{sent.push(params)},'viewer')
  await Promise.all([queue.prepare({id:target}),queue.prepare({id:target,keepSource:true})])
  assert.deepEqual(sent,[{id:target,client:'viewer',order:1}])
})
const row={source:'github',accountId:'one',repo:'sample/game',number:42,title:'Test',state:'open',date:'2026-10-10'}
const data={pull:row,headSha:target,accountId:'one',files:[{path,patch:'diff'}],comments:[],body:'',diffKey:'one.42.base.head'}
test('preview is scoped by server, PR, repo and account and rejects newer versions',()=>{
  let server='A'
  const cache=reviewCache(()=>server)
  cache.save(row,data)
  for(const changed of [{accountId:'two'},{source:'git'},{repo:'sample/other'},{number:12}]){
    assert(!cache.get({...row,...changed}))
  }
  assert.equal(cache.get(row).data,data)
  server='B'
  assert(!cache.get(row))
  server='A'
  assert(!cache.get({...row,date:'2026-10-11'}))
  cache.save(row,data)
  assert(!cache.get({...row,headSha:base}))
})
test('preview bounds entry count and size',()=>{
  const cache=reviewCache(()=>'A',{limit:1,budget:2000})
  cache.save(row,data)
  const row2={...row,number:12}
  cache.save(row2,{...data,pull:row2})
  assert(cache.get(row2))
  assert(!cache.get(row))
  cache.save(row2,{...data,pull:row2,body:'x'.repeat(3000)})
  assert(!cache.get(row2))
})
test('reuse only verified patches, keep fresh comments and permission state',()=>{
  const fresh={...data,files:[],filesReused:true,comments:[{body:'new'}],canComment:false}
  const result=mergeReview(fresh,data)
  assert.equal(result.files,data.files)
  assert.equal(result.comments,fresh.comments)
  assert.equal(result.canComment,false)
  for(const changed of [{headSha:base},{diffKey:'new'},{accountId:'another'},{pull:{number:3}}])
    assert.throws(()=>mergeReview({...fresh,...changed},data),/cached diff changed/)
})
