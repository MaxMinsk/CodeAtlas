import assert from 'node:assert/strict'
import test from 'node:test'
import {createDiffPreferences} from '../wwwroot/diff-preferences.js'

test('review layout follows the PR across files and reloads, independent of other repositories',()=>{
  const storage={getItem(k){return this[k]},setItem(k,v){this[k]=v}}
  const modes=createDiffPreferences(()=>storage)
  const initial={split:false,wrap:false,splitWrap:true}
  const file=modes('Example/One#21')
  assert.deepEqual(file.state,initial)
  const changed={split:true,wrap:true,splitWrap:false}
  Object.assign(file.state,changed)
  file.save()
  assert.deepEqual(modes('Example/One#21').state,changed)
  const reload=createDiffPreferences(()=>storage)
  assert.deepEqual(reload('Example/One#21').state,changed)
  assert.deepEqual(reload('Example/Two#21').state,initial)
  assert.deepEqual(reload('Example/One#22').state,initial)
})

test('unavailable storage keeps session layout in memory, bounded to the latest 32 reviews',()=>{
  const modes=createDiffPreferences(()=>{throw Error('Storage unavailable')})
  for(let n=0;n<33;n++){
    const file=modes('Example/Game#'+n)
    file.state.split=true
    file.save()
  }
  assert.equal(modes('Example/Game#0').state.split,false)
  assert.equal(modes('Example/Game#1').state.split,true)
  assert.equal(modes('Example/Game#32').state.split,true)
})
