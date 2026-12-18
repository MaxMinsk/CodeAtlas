import assert from 'node:assert/strict'
import test from 'node:test'
import {findMatches} from '../wwwroot/file-find.js'

test('Find in file uses literal source text and UTF-16 columns across tokens',()=>{
  const query='F(a[0], @"c:\\temp") + x.*'
  const text='😀İ '+query+'; '+query
  const {rows,first,count}=findMatches(['',text],query)
  assert.equal(first,0)
  assert.equal(count,2)
  assert.deepEqual(rows.get(2),{first:0,columns:[4,4+query.length+2]})
  assert.equal(findMatches(['x.a','xza'],'x.a').count,1)
  assert.equal(findMatches(['xx','yy'],'xy').count,0)
  assert.equal(findMatches([text],'').first,-1)
})

test('Anchor starts on the current hit or the next one, with wraparound',()=>{
  const lines=['test TEST','', 'Test']
  const from=(line,col)=>findMatches(lines,'test',false,{line,col}).first
  assert.equal(from(1,1),0)
  assert.equal(from(1,3),1)
  assert.equal(from(2,1),2)
  assert.equal(from(3,3),0)
  assert.equal(findMatches(lines,'test',true).count,1)
  assert.equal(findMatches(['Привет, мир!'],'привет').count,1)
  assert.equal(findMatches(['Привет, мир!'],'привет',true).count,0)
})

test('All hits remain navigable on a long source line',()=>{
  const lines=['a'.repeat(10000),'a']
  const {count,rows,first}=findMatches(lines,'a',false,{line:1,col:9850})
  assert.equal(count,10001)
  assert.equal(first,9849)
  assert.equal(rows.get(2).first,10000)
})
