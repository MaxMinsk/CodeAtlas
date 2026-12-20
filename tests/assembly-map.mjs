import test from 'node:test'
import assert from 'node:assert/strict'
import {assemblyMap} from '../wwwroot/assembly-map.js'
import {layout} from '../wwwroot/assembly-layout.js'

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
  const positions=layout(spec)
  assert.deepEqual(positions[0],[0,0,0])
  assert.ok(positions.flat().every(Number.isFinite))
  assert.deepEqual(layout(spec),positions)
})
