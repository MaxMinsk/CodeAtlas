import {createLayout} from './assembly-layout.js'

let step
self.onmessage=({data})=>{
  if(data.spec)step=createLayout(data.spec)
  const result=step(data.input,data.steps)
  self.postMessage(result,[result.coords.buffer])
}
