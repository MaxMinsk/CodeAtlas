// CODEATLAS_SCROLL_BENCH=git (lazy patches) or github (inline patches)
// node tests/review-stream.mjs. The fixture delays patches and analysis by 120 ms.
export async function measureScroll(port,source){
  const speed=Number(process.env.CODEATLAS_SCROLL_SPEED||4)
  if(!Number.isFinite(speed)||speed<=0)throw Error('Expected a positive scroll speed in pixels per millisecond.')
  const results=await port.evaluate(async (el,velocity)=>{
    const frame=()=>new Promise(resolve=>requestAnimationFrame(resolve))
    const samples=[]
    for(const direction of [1,-1]){
      await new Promise(resolve=>setTimeout(resolve,600))
      const start=await frame()
      let prev=start,missing=0,plain=0,peak=0
      const gaps=[],seen=new Set()
      while(prev-start<3000){
        const time=await frame()
        const dt=time-prev
        gaps.push(dt)
        prev=time
        const bounds=el.getBoundingClientRect()
        // Sample the leading edge, with a small margin for the sticky toolbar.
        const point=direction>0?bounds.bottom-45:bounds.top+65
        const node=document.elementFromPoint(bounds.left+bounds.width*.5,point)?.closest('.rv-slot')
        if(node)seen.add(node.dataset.slot)
        if(!node?.querySelector('.rd-row'))missing++
        if(!node?.querySelector('.sd-scope')||!node.querySelector('.rd-symbol'))plain++
        peak=Math.max(peak,el.querySelectorAll('.rv-slot .rd-header').length)
        el.scrollTop+=direction*dt*velocity
      }
      gaps.sort((a,b)=>a-b)
      samples.push({direction,files:seen.size,frames:gaps.length,missing,plain,peak,
        p95:Math.round(gaps[Math.floor(gaps.length*.95)]),over50:gaps.filter(n=>n>50).length})
    }
    return samples
  },speed)
  console.log(source,speed,JSON.stringify(results))
}
