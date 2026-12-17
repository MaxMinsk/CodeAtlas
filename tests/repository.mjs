// Usage: node tests/repository.mjs 5191 (against tests/fixture.mjs, --exclude Excluded.cs)
import assert from 'node:assert/strict'
const base='http://127.0.0.1:'+Number(process.argv[2]||5191)+'/api/'
let sha
async function request(route,params={}){
  const response=await fetch(base+route+'?'+new URLSearchParams({...params,sha}))
  assert.equal(response.status,200,route)
  return response.json()
}
const first=await request('status')
assert(first.ready,'Wait for the server to finish indexing')
sha=first.sha
assert.equal(first.stats.branch,'develop')
assert.equal(first.stats.progress.total,first.files.length)
assert.equal(first.stats.progress.errors,0)
assert.equal(first.stats.progress.number,3)
assert(first.stats.memory>0)
assert(!first.files.includes('Excluded.cs'))
assert(!first.files.includes('note.txt'))
assert.equal((await request('status')).files,undefined)
const root=await request('file',{path:'Root.cs'})
assert.match(root.lines[0],/Level => 42/)
assert.deepEqual(root.blame,[])
const path='Assets/Тест с пробелом/Hit.cs'
assert(first.files.includes(path))
assert.equal((await request('blame',{path}))[0].author,'Fixture')
const hit=await request('file',{path})
const reference=hit.tokens[0].find(t=>t.style==='method'&&!t.declaration)
const symbol=await request('symbol/'+reference.id)
assert.match(symbol.declaration.file,/Group0\/Unit1.cs$/)
assert(symbol.usages.some(h=>h.file===path))
assert((await request('search',{q:'Game.Unit1.Read0(1)',scope:'text'})).some(h=>h.file===path))
assert.equal((await request('search',{q:'тест с ПРОБЕЛОМ',scope:'files'}))[0].file,path)
console.log('PASS: external repo, branch isolation, nested paths, Unicode, lazy blame, cross-file binding, search, live stats')
console.log(first.stats)
