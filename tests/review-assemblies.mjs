import test from 'node:test'
import assert from 'node:assert/strict'
import {assemblyPaths,assemblyOwners,mapRequests} from '../wwwroot/review-assemblies.js'

test('the two maps follow renames and omit files absent from that revision',()=>{
  const files=[
    {status:'renamed',previousPath:'Old.cs',path:'New.cs'},
    {status:'added',path:'New.asmref'},
    {status:'removed',path:'Old.asmdef'},
    {path:'README.md'},{path:'New.cs'}
  ]
  const current=assemblyPaths(files,false),parent=assemblyPaths(files,true)
  assert.deepEqual(current.unique,['New.cs','New.asmref'])
  assert.deepEqual(parent.unique,['Old.cs','Old.asmdef','New.cs'])
  assert.equal(current.paths[2],null)
  assert.equal(parent.paths[1],null)
  assert.ok(current.omitted&&parent.omitted)
})

test('owner batches preserve focus, missing owners and per-assembly counts',async()=>{
  const paths=Array.from({length:502},(_,i)=>i+'.cs')
  const batches=[]
  const request=async(route,{sha},files)=>{
    batches.push(files.length)
    return {sha,owners:files.map(p=>p==='500.cs'?null:p==='501.cs'?'B':'A')}
  }
  const map=await assemblyOwners(paths,'head',request,null,()=>true)
  assert.deepEqual(batches,[500,2])
  assert.deepEqual([...map.changed],[['A',500],['B',1]])
  assert.equal(map.focus('501.cs'),'B')
  assert.equal(map.focus('500.cs'),'A')
  assert.equal(map.partial,true)
})

test('stale or incomplete ownership results cannot open the map',async()=>{
  for(const response of [{sha:'old',owners:['A']},{sha:'head',owners:[]}]){
    await assert.rejects(assemblyOwners(['A.cs'],'head',async()=>response,null,()=>true),/Snapshot changed/)
  }
})

test('rapid head → parent → head ignores stale completions and can be cancelled',()=>{
  const button=label=>({innerHTML:label,title:label,dataset:{}})
  const head=button('Changed assemblies'),parent=button('Parent map')
  const requests=mapRequests()
  const a=requests.start(head)
  head.innerHTML='Waiting'
  const b=requests.start(parent)
  const c=requests.start(head)
  head.innerHTML='Preparing'
  a.finish()
  b.finish()
  assert.ok(a.signal.aborted&&b.signal.aborted&&!c.signal.aborted)
  assert.equal(head.innerHTML,'Preparing')
  assert.equal(requests.start(head),null)
  assert.ok(c.signal.aborted)
  assert.deepEqual(head,button('Changed assemblies'))
  assert.deepEqual(parent,button('Parent map'))
})
