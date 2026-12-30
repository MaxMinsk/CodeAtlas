// Time the Changes endpoints with Code pinned to develop or following HEAD.
import assert from 'node:assert/strict'
import {unityFixture} from './unity-fixture.mjs'

const [atlas='bin/Release/net10.0/CodeAtlas.dll',size='200',repeat='2',baseline]=process.argv.slice(2)
const count=Number(size),runs=Number(repeat)
assert(Number.isInteger(count)&&count>=2&&count<=20000)
assert(Number.isInteger(runs)&&runs>=1&&runs<=20)
const {git,write,commit,asmdef,withServer,close}=unityFixture(atlas)
const path='Assets/Feature/Edit.cs'
const edit=n=>write(path,'public class Edit { public int Read() => Rules.Value() + '+n+'; }\n')
function checkFiles(work,cache,reindexedFiles){
  assert.deepEqual(work,{cache,reindexedFiles,reusedFiles:count+2-reindexedFiles,skipped:0})
}
const results={after:{}}
if(baseline)results.before={}
try{
  git('init','-b','develop')
  asmdef('Shared')
  asmdef('Feature',['Shared'])
  write('Assets/Shared/Rules.cs','public static class Rules { public static int Value() => 42; }\n')
  edit(0)
  for(let i=0;i<count;i++){
    const name='Module'+Math.floor(i/100)
    if(i%100===0)asmdef(name,['Shared'])
    write('Assets/'+name+'/Unit'+i+'.cs','public class Unit'+i+' { public int Read() => Rules.Value(); }\n')
  }
  const base=commit('base')
  git('switch','-qc','feature')
  edit(1)
  const head=commit('feature')
  edit(2)
  git('add',path)
  async function run(ref,index,variant){
    const samples=results[variant]
    const dll=variant==='before'?baseline:atlas
    console.log('pair',ref===head?'same':'other',index,variant)
    await withServer(['--ref',ref,'--watch','0'],async server=>{
      const ready=await server.ready(ref)
      assert.equal(ready.stats.progress.errors,0)
      if(variant==='after'){
        checkFiles(ready.stats.fileWork,index?'hit':'saved',index?0:count+2)
        assert(ready.stats.timings.elapsedMs>=0)
      }
      async function post(view,data){
        const res=await fetch(server.base+'local/graph',{method:'POST',
          headers:{Origin:new URL(server.base).origin,'X-CodeAtlas-Session':ready.stats.serverId,'Content-Type':'application/json'},
          body:JSON.stringify({view,head,...data})})
        if(!res.ok)assert.fail(view+' '+data.action+' '+res.status+': '+await res.text())
        return res.json()
      }
      async function measure(label,n,view='all'){
        const start=performance.now()
        const result=await post(view,{action:'prepare'})
        const ms=Math.round(performance.now()-start)
        if(variant==='after'){
          checkFiles(result.fileWork,result.cache,result.cache==='saved'?1:0)
          if(label==='other-head')checkFiles(result.headWork,index?'hit':'saved',index?0:1)
          else assert.equal(result.headWork,null)
          const t=result.timings
          for(const value of [t.elapsedMs,t.discoveryMs,t.waitMs,t.indexMs,t.cacheReadMs,t.analysisMs])
            assert(Number.isInteger(value)&&value>=0)
          if(result.cache==='memory')assert.equal(t.indexMs,0)
          if(result.cache==='hit')assert.equal(t.analysisMs,0)
        }
        samples[label]??=[]
        samples[label].push(ms)
        const file=await post(view,{snapshot:result.snapshot,action:'file',path})
        assert(file.lines[0].includes('Value() + '+n+';'))
        const token=file.tokens[0].find(t=>file.lines[0].slice(t.start,t.start+t.length)==='Value')
        const symbol=await post(view,{snapshot:result.snapshot,action:'symbol',id:token.id})
        assert.equal(symbol.declaration.file,'Assets/Shared/Rules.cs')
        assert(symbol.usages.some(s=>s.file===path))
        console.log(label,ms,result.cache)
        return result
      }
      const n=3+index
      edit(n)
      const first=await measure(ref===head?'same-head':'other-head',n)
      const cached=await measure('repeat',n)
      assert.equal(cached.cache,'memory')
      assert.equal(first.snapshot,cached.snapshot)
      const staged=await measure('staged',2,'staged')
      const again=await measure('repeat-staged',2,'staged')
      if(variant==='after'){
        assert.equal(first.cache,'saved')
        assert.equal(staged.cache,index===0?'saved':'hit')
        assert.equal(again.cache,'memory')
        assert.equal(staged.snapshot,again.snapshot)
      }
      const back=await measure('back',n)
      assert.equal(back.cache,'memory')
      edit(n+100)
      const body=await measure('method',n+100)
      assert.notEqual(back.sha,body.sha)
      assert.equal((await server.get('status')).sha,ref)
      if(variant==='after'&&ref===base&&index===runs-1&&!baseline){
        git('add',path)
        const updated=await post('staged',{action:'prepare'})
        assert.notEqual(updated.sha,staged.sha)
        const source=await post('staged',{action:'file',path,snapshot:updated.snapshot})
        assert(source.lines[0].includes('Value() + '+(n+100)+';'))
        assert.equal((await post('all',{action:'prepare'})).cache,'memory')
        git('restore','--source=HEAD','--staged','--worktree',path)
        const work=async()=>(await post('all',{action:'prepare'})).fileWork
        checkFiles(await work(),'clean',0)
        // Rebinding a method and rebuilding its assembly touch different
        // numbers of files, even though each updates just one assembly.
        const unit='Assets/Module0/Unit0.cs'
        write(unit,'public class Unit0 { public int Read() => Rules.Value() + 1; }\n')
        checkFiles(await work(),'saved',1)
        write(unit,'public class Unit0 { public int Read(int k) => Rules.Value() + k; }\n')
        checkFiles(await work(),'saved',Math.min(100,count))
        // The fixture limits sources to 2 KiB. Exclude a now-skipped path
        // from both counts while still rebinding the rest of its assembly.
        write(unit,'//'+'.'.repeat(3000))
        const rebuilt=Math.min(100,count)-1
        assert.deepEqual(await work(),{cache:'saved',reindexedFiles:rebuilt,reusedFiles:count+1-rebuilt,skipped:1})
      }
    },{dll,cache:variant+ref})
  }
  // Isolate caches by scenario. Both binaries see the same Git commits and
  // exact local bytes. Alternate order to reduce file-system warmup bias.
  for(const ref of [head,base])for(let i=0;i<runs;i++){
    const order=Object.keys(results)
    if(i%2===0)order.reverse()
    for(const variant of order)await run(ref,i,variant)
  }
  console.log(JSON.stringify({count,runs,results}))
}finally{close()}
