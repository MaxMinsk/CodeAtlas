import test from 'node:test'
import assert from 'node:assert/strict'
import {readRepositorySetting} from '../wwwroot/repository-settings.js'

const stats={repositoryKey:'canonical',previousRepositoryKey:'old'}
const viewed=(reviewer,pr)=>id=>'atlas.review.'+JSON.stringify([id,'github',pr,reviewer])

test('Windows settings follow the repository key without crossing PR or reviewer',()=>{
  const data=new Map()
  const storage={getItem:key=>data.get(key)??null,setItem:(key,value)=>data.set(key,value)}
  for(const key of [id=>'atlas.lastFetch.'+id,id=>'atlas.branchFavorites.'+id,viewed('abc',7)]){
    data.set(key('old'),'saved')
    assert.equal(readRepositorySetting(stats,key,storage),'saved')
    assert.equal(data.get(key('canonical')),'saved')
    data.set(key('canonical'),'')
    assert.equal(readRepositorySetting(stats,key,storage),'')
  }
  assert.equal(readRepositorySetting(stats,viewed('xyz',7),storage),null)
  assert.equal(readRepositorySetting(stats,viewed('abc',8),storage),null)
})

test('read-only storage still returns the old value',()=>{
  const key=viewed('abc',7)
  const storage={getItem:k=>k===key('old')?'saved':null,setItem(){throw Error('quota')}}
  assert.equal(readRepositorySetting(stats,key,storage),'saved')
  assert.equal(readRepositorySetting({repositoryKey:'new'},key,storage),null)
})
