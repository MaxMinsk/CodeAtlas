import test from 'node:test'
import assert from 'node:assert/strict'
import {assemblyMap} from '../wwwroot/assembly-map.js'
import {createLayout} from '../wwwroot/assembly-layout.js'
import {assemblyPreferences,storedPrefixes} from '../wwwroot/assembly-preferences.js'

const map=assemblyMap([
  {name:'Features.Chat.Public',path:'Assets/Features/Chat/Public/F.asmdef',lines:3,files:1,references:['Core','Core','Missing']},
  {name:'Features.Chat.Editor',path:'Assets/Features/Chat/Editor/G.asmdef',lines:7,files:2,references:['Features.Chat.Public','Core']},
  {name:'Core',path:null,files:3,lines:20,references:[]},
  {name:'UI',files:1,lines:6,references:['Features.Chat.Public']},
  {name:'Unrelated',files:1,lines:1,references:['UI']}
])
const view=options=>map.project({clustered:true,expanded:new Set(),focus:false,selected:0,hidden:new Set(),...options})
const group=map.groups[0].i

test('a constellation aggregates directed edges and counts internal references once',()=>{
  const {current,edges,visible,references}=view()
  assert.equal(current.i,group)
  assert.deepEqual([visible,references,current.lines,current.files,current.internal],[5,5,10,3,1])
  assert.deepEqual(edges,[[group,2,2],[3,group,1],[4,3,1]])
  assert.equal(current.used.get(3),1)
  assert.equal(current.refs.get(2),2)
  assert.equal(view({clustered:false}).references,references)
})

test('drilling keeps both direct neighbors, filtering recomputes counts without changing the source',()=>{
  const detail=view({expanded:new Set([group])})
  assert.deepEqual([...detail.nodes.keys()],[0,1,2,3])
  assert.equal(detail.current.i,0)
  assert.equal(detail.references,4)
  const filtered=view({hidden:new Set([1]),focus:true})
  assert.deepEqual([...filtered.nodes.keys()],[group,2,3])
  assert.deepEqual([filtered.current.lines,filtered.visible,filtered.references],[3,3,2])
  assert.equal(view().current.lines,10)
})

test('force layout stays deterministic with a pinned assembly',()=>{
  const spec={points:[[0,20,false],[1,12,true],[2,15,false]],links:[[0,1,1]],aspect:1.6,center:0}
  const {coords,active}=createLayout(spec)()
  assert.equal(active,false)
  assert.deepEqual([...coords.slice(0,2)],[0,0])
  assert.ok(coords.every(Number.isFinite))
  assert.deepEqual(createLayout(spec)().coords,coords)
})

test('drag holds a node, transfers motion along an edge and eventually goes idle',()=>{
  const step=createLayout({points:[[5,20,false],[1,12,false]],links:[[1,5]],aspect:1.6,center:-1})
  const initial=step().coords
  const drag={id:5,x:initial[0]+200,y:initial[1]}
  const held=step(drag,12)
  assert.equal(held.coords[0],drag.x)
  assert.ok(held.coords[2]>initial[2]+3)
  const released=step({...drag,release:true})
  assert.ok(released.active)
  assert.ok(released.coords[0]<drag.x)
  assert.ok(released.coords[0]>drag.x-15)
  const settled=step(null,100)
  assert.equal(settled.active,false)
  assert.deepEqual(step().coords,settled.coords)
  assert.ok(settled.coords.every(Number.isFinite))
})

test('the Neighbors center returns smoothly and remains fixed when other nodes move',()=>{
  const step=createLayout({points:[[2,9],[3,14]],links:[[2,3]],aspect:1.1,center:2})
  step({id:2,x:100,y:50})
  const {coords}=step({id:2,x:100,y:50,release:true})
  assert.ok(coords[0]>0&&coords[0]<100)
  assert.deepEqual([...step(null,100).coords.slice(0,2)],[0,0])
  assert.deepEqual([...step({id:3,x:120,y:40}).coords.slice(0,2)],[0,0])
})

test('excluded members contribute no lines or edges and search reveals only the selected unit',()=>{
  const excluded=new Set([0,1])
  const filtered=view({excluded})
  assert.equal(filtered.visible,3)
  assert.equal(filtered.nodes.has(group),false)
  const found=view({excluded,selected:0,revealed:0})
  assert.equal(found.visible,4)
  assert.equal(found.current.name,'Features.Chat.Public')
  assert.equal(found.current.lines,3)
  assert.equal(found.current.refs.get(2),1)
  assert.equal(found.owner.has(1),false)
  assert.equal(view({excluded:new Set([0,1,2,3,4])}).nodes.size,0)
  assert.equal(view().visible,5)
})

test('prefix defaults and overrides are isolated per project with storage unavailable',()=>{
  const a=assemblyPreferences({repositoryKey:'a'})
  assert.deepEqual(a.prefixes,['Common.','Zenject','UniTask'])
  assert.equal(a.ignore,true)
  a.setIgnore(false)
  a.setPrefixes([' Studio.Shared. ','','Studio.Shared.','Other'])
  assert.deepEqual(assemblyPreferences({repositoryKey:'a'}).prefixes,['Studio.Shared.','Other'])
  const b=assemblyPreferences({repositoryKey:'b'})
  assert.deepEqual(b.prefixes,['Common.','Zenject','UniTask'])
  assert.equal(b.ignore,true)
  a.setPrefixes([])
  assert.deepEqual(a.prefixes,[])
  assert.deepEqual(storedPrefixes({prefix:'Core.'}),['Core.','Zenject','UniTask'])
  assert.deepEqual(storedPrefixes({prefixes:[]}),[])
})
