import {createLayout} from './assembly-layout.js'

// Only one tick can be in flight. A busy worker receives the latest pointer
// position on the next frame, never a queue of stale mouse events.
export function assemblyMotion(spec,update,schedule){
  let worker,step,pending,active=false,busy=false,disposed=false,last=0
  function receive({coords,active:running}){
    if(disposed)return
    busy=false
    active=running
    update(coords,pending?.id)
    if(worker||active)schedule()
  }
  function local(){
    worker?.terminate()
    worker=null
    step=createLayout(spec)
    receive(step())
    schedule()
  }
  if(spec.points.length<65)local()
  else try{
    worker=new Worker(new URL('./assembly-worker.js',import.meta.url),{type:'module'})
    worker.onmessage=e=>receive(e.data)
    worker.onerror=e=>{e.preventDefault();if(!disposed)local()}
    worker.postMessage({spec})
    busy=true
  }catch{local()}

  return {
    move(id,x,y,release){
      if(!active)last=0
      pending={id,x,y,release}
      schedule()
    },
    tick(time){
      if(busy||(!active&&!pending))return
      // Fixed 60 Hz physics on both high refresh and slower displays.
      // Limit catch-up after a background tab or a very large layout.
      const period=1000/60
      const due=last?Math.floor((time-last)/period):1
      if(!due&&!pending){schedule();return}
      const cap=spec.points.length>800?1:3
      const steps=Math.min(cap,due)
      last=!last||due>cap?time:last+steps*period
      const input=pending
      pending=null
      if(worker){
        busy=true
        worker.postMessage({input,steps})
      }else receive(step(input,steps))
    },
    dispose(){
      disposed=true
      worker?.terminate()
    }
  }
}
