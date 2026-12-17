// After dotnet build -c Release. Only uses its own temporary fixture and cache.
import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {once} from 'node:events'
import {mkdtempSync,writeFileSync,readdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createServer} from 'node:net'
import {setTimeout as pause} from 'node:timers/promises'

const repo=execFileSync(process.execPath,['tests/fixture.mjs','120'],{encoding:'utf8'}).trim()
const cache=mkdtempSync(join(tmpdir(),'CodeAtlas cache '))
const common=['bin/Release/net10.0/CodeAtlas.dll','--repo',repo,'--cache-dir',cache]
const portProbe=createServer()
portProbe.listen(0,'127.0.0.1')
await once(portProbe,'listening')
const port=String(portProbe.address().port)
portProbe.close()
await once(portProbe,'close')
let child
async function stop(){
  if(child && child.exitCode===null && child.signalCode===null){
    const exit=once(child,'exit')
    child.kill()
    await exit
  }
}
async function run(...args){
  let log=''
  child=spawn('dotnet',[...common,'--port',port,...args],{windowsHide:true})
  for(const stream of [child.stdout,child.stderr])stream.on('data',chunk=>log+=chunk)
  const get=async route=>{
    const response=await fetch('http://127.0.0.1:'+port+'/api/'+route)
    assert.equal(response.status,200)
    return response.json()
  }
  try{
    let previous=0
    for(let tries=0;tries<600;tries++){
      await pause(50)
      if(child.exitCode!==null)throw Error(log)
      let status
      try{status=await get('status?details=true')}catch(error){if(error.cause?.code==='ECONNREFUSED')continue;throw error}
      const {stats,sha}=status
      assert(!stats.error,stats.error)
      assert(stats.overall>=previous,'Progress regressed')
      previous=stats.overall
      if(!status.ready)continue
      assert.equal(stats.overall,100)
      const file=await get('file?path=Assets/Combat/Group0/Unit1.cs&sha='+sha)
      const text=await get('search?scope=text&q=Unit0.Read0&sha='+sha)
      assert(text.length)
      const method=file.members.find(m=>m.declaration.label.includes('Read0('))
      const symbol=method?await get('symbol/'+method.declaration.id+'?sha='+sha):null
      return {file,text,symbol,stats,log}
    }
    throw Error('Timed out: '+log)
  }finally{await stop()}
}

const cold=await run()
assert.equal(cold.stats.cache.state,'saved')
const warm=await run()
assert.equal(warm.stats.cache.state,'hit')
assert(!warm.log.includes('Reading Git'))
assert.equal(warm.stats.lastIndexed,cold.stats.lastIndexed)
assert.deepEqual(warm.file,cold.file)
assert.deepEqual(warm.symbol,cold.symbol)
assert(warm.symbol.usages.length)
assert.deepEqual(warm.text,cold.text)
const [snapshot]=readdirSync(cache,{recursive:true}).filter(p=>p.endsWith('.atlas'))
assert(snapshot)
writeFileSync(join(cache,snapshot),'broken snapshot')
const repaired=await run()
assert.equal(repaired.stats.cache.state,'saved')
assert.deepEqual(repaired.file,cold.file)
assert.equal((await run('--no-cache')).stats.cache.state,'disabled')
const partial=await run('--exclude','Root.cs')
assert.equal(partial.stats.cache.state,'saved')
assert(partial.stats.progress.errors>0)
assert(partial.stats.diagnostics[0].examples[0].message.includes('Root'))
const again=await run('--exclude','Root.cs')
assert.equal(again.stats.cache.state,'hit')
assert.deepEqual(again.stats.diagnostics,partial.stats.diagnostics)
const textOnly=await run('--text-only')
assert.equal(textOnly.stats.cache.state,'saved')
assert.equal(textOnly.symbol,null)
assert.deepEqual((await run('--text-only')).file,textOnly.file)
console.log('PASS: monotone progress, warm snapshot, search and graph equivalence, corruption recovery, diagnostics, filters, text-only, opt-out')
