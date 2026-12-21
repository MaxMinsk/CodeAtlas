import assert from 'node:assert/strict'
import {once} from 'node:events'
import {createServer} from 'node:net'
import test from 'node:test'
import {testPort} from './loopback.mjs'

test('skip low ephemeral ports that can trigger a fetch bad port error',async()=>{
  const tried=[]
  const chosen=await testPort(port=>{
    tried.push(port)
    if(tried.length===1)return 10080
    if(tried.length===2)throw Object.assign(Error('busy'),{code:'EADDRINUSE'})
    return port
  })
  assert.equal(tried[0],0)
  assert.equal(tried.length,3)
  assert.ok(chosen>=20000&&chosen<40000)
  await assert.rejects(testPort(()=>10080),/loopback port/)
  await assert.rejects(testPort(()=>{throw Error('bind failed')}),/bind failed/)
})

test('the probe releases the port before the backend starts',async()=>{
  const port=await testPort()
  const server=createServer().listen(port,'127.0.0.1')
  await once(server,'listening')
  try{
    assert.equal(server.address().port,port)
  }finally{
    server.close()
  }
})
