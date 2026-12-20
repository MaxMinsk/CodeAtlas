import assert from 'node:assert/strict'

// The two visible nodes have different radii. Track their actual painted centers
// without depending on the random-looking arrangement or exposing a test API.
export async function testAssemblyMotion(page,graph){
  const canvas=graph.locator('canvas.network')
  await canvas.evaluate(el=>{
    const ctx=el.getContext('2d'),clear=ctx.clearRect,arc=ctx.arc
    el.frames=0
    ctx.clearRect=function(...args){el.centers=new Map();el.frames++;return clear.apply(this,args)}
    ctx.arc=function(x,y,r,...args){
      if(x===0&&y===0&&r>10){
        const {e,f}=this.getTransform()
        el.centers.set(e,{x:e,y:f,r})
      }
      return arc.call(this,x,y,r,...args)
    }
  })
  await graph.locator('[data-op=fit]').click()
  await page.waitForFunction(()=>document.querySelector('canvas.network').centers?.size===2)
  const read=()=>canvas.evaluate(el=>[...el.centers.values()].sort((a,b)=>b.r-a.r))
  const [node,neighbor]=await read()
  const box=await canvas.boundingBox()
  const x=box.x+node.x,y=box.y+node.y
  const dx=x>box.x+box.width/2?115:-115
  await page.mouse.move(x,y)
  await page.mouse.down()
  await page.mouse.move(x+dx,y+35,{steps:8})
  await page.waitForFunction(target=>[...document.querySelector('canvas.network').centers.values()]
    .some(p=>Math.abs(p.x-target)<2),node.x+dx)
  const [,moved]=await read()
  assert.ok(Math.hypot(moved.x-neighbor.x,moved.y-neighbor.y)>1)
  await page.mouse.up()
  await page.waitForFunction(target=>[...document.querySelector('canvas.network').centers.values()]
    .every(p=>Math.abs(p.x-target)>4),node.x+dx)
  await page.waitForFunction(()=>{
    const el=document.querySelector('canvas.network')
    if(el.frames!==el.last){el.last=el.frames;el.since=performance.now()}
    return performance.now()-el.since>180
  })
  await canvas.evaluate(el=>{
    const ctx=el.getContext('2d')
    delete ctx.clearRect
    delete ctx.arc
  })
  console.log('PASS node follows pointer, neighbor moves, release settles and stops repainting')
}

export async function testAssemblyWorker(page){
  const result=await page.evaluate(async()=>{
    const worker=new Worker('/assembly-worker.js',{type:'module'})
    try{
      function send(data){
        return new Promise((resolve,reject)=>{
          worker.onmessage=e=>resolve(e.data)
          worker.onerror=e=>reject(Error(e.message))
          worker.postMessage(data)
        })
      }
      const points=Array.from({length:120},(_,i)=>[i+5,8,false])
      const spec={points,links:points.slice(1).map(([id])=>[id,5]),aspect:1.5,center:-1}
      const first=await send({spec})
      const input={id:5,x:first.coords[0]+160,y:first.coords[1]}
      const held=await send({input,steps:8})
      const after=await send({input:{...input,release:true},steps:100})
      return [held.coords[0]===input.x,held.active,!after.active,after.coords[0]!==input.x,after.coords.every(Number.isFinite)]
    }finally{worker.terminate()}
  })
  assert.deepEqual(result,[true,true,true,true,true])
  console.log('PASS live force worker with 120 assemblies')
}
