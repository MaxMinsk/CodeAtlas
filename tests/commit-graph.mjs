import test from 'node:test'
import assert from 'node:assert/strict'
import {commitLanes,commitGraph} from '../wwwroot/commit-graph.js'

const row=(fullSha,...parents)=>({fullSha,parents})
test('merge lanes survive paging, converge once and leave the common parent on its own lane',()=>{
  const history=[row('merge','first','second'),row('second','common'),row('first','common'),row('common')]
  const {tracks,width}=commitLanes(history)
  assert.deepEqual(commitLanes(history.slice(0,2)).tracks,tracks.slice(0,2))
  assert.equal(width,2)
  assert.deepEqual(tracks.map(t=>t.lane),[0,1,0,1])
  assert.deepEqual(tracks[0].segments,[[0,0,false],[0,1,false]])
  assert.deepEqual(tracks[2].segments,[[1,1,true],[0,1,false]])
  assert.deepEqual(tracks[3],{lane:1,incoming:true,segments:[]})
})

test('octopus merge keeps all direct parents and filtered rows never imply a link',()=>{
  const ids=Array.from({length:12},(_,i)=>String(i))
  const rows=[row('merge',...ids),...ids.map(id=>row(id,'base')),row('base')]
  assert.equal(commitLanes(rows).tracks[0].segments.length,ids.length)
  assert.match(commitGraph(rows)[0],/cl-merge/)
  assert.equal(commitGraph([{fullSha:'a',parents:null},row('b')]),null)
  assert.match(commitGraph([{...row('a'),boundary:true}])[0],/cl-boundary/)
})
