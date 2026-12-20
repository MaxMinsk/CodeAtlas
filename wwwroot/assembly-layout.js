import {forceSimulation,forceLink,forceManyBody,forceCollide,forceX,forceY} from './vendor/graph-force.js'

// Keep the simulation in world coordinates for the lifetime of this projection.
// Labels and paths never enter the worker. Only x/y pairs cross on each tick.
export function createLayout({points,links,aspect,center}){
  const density=Math.min(1,Math.sqrt(35/points.length))
  const spacing=28+68*density
  const k=Math.sqrt(Math.max(.55,Math.min(2.5,aspect)))
  const nodes=points.map(([id,r,member],index)=>{
    const a=2.39996323*index,dist=spacing*Math.sqrt(index)
    const pinned=id===center
    const x=Math.cos(a)*dist*k,y=Math.sin(a)*dist/k
    return {id,r,x,y,tx:x,ty:y,member,...(pinned?{fx:0,fy:0}:{})}
  })
  const edges=links.map(([source,target])=>({source,target}))
  const sim=forceSimulation(nodes).stop()
    .force('x',forceX(n=>n.member?0:n.tx*.44).strength(n=>n.member ? .65 : .09/(k*k)))
    .force('y',forceY(n=>n.member?0:n.ty*.44).strength(n=>n.member ? .65 : .09*k*k))
    .force('links',forceLink(edges).id(n=>n.id).distance(e=>spacing+e.source.r+e.target.r).strength(.06))
    .force('charge',forceManyBody().strength(-spacing*9).distanceMax(spacing*7))
    .force('collision',forceCollide(n=>n.r+spacing*.27).iterations(2))
  const ticks=nodes.length>800?44:90
  sim.alphaDecay(1-Math.pow(.003,1/ticks)).tick(ticks)
  sim.alpha(0).alphaDecay(.073).velocityDecay(.36)
  const byId=new Map(nodes.map(n=>[n.id,n]))
  const anchor=byId.get(center)
  let held
  return function step(input,steps=1){
    if(input){
      const {id,x,y,release}=input
      const n=byId.get(id)
      if(held&&held!==n&&held!==anchor)held.fx=held.fy=null
      held=release?null:n
      n.x=x;n.y=y;n.vx=n.vy=0
      n.fx=release&&n!==anchor?null:x
      n.fy=release&&n!==anchor?null:y
      sim.alpha(.22)
    }
    // Cooling also stops the loop if the pointer is held still.
    for(let i=0;i<steps&&sim.alpha()>sim.alphaMin();i++){
      if(anchor&&held!==anchor){
        // The center of Neighbors is pinned. Ease it back instead of snapping.
        anchor.fx*=.87;anchor.fy*=.87
        if(sim.alpha()<.0011)anchor.fx=anchor.fy=0
      }
      sim.tick()
    }
    const coords=new Float64Array(nodes.length*2)
    for(let i=0;i<nodes.length;i++){
      coords[2*i]=nodes[i].x
      coords[2*i+1]=nodes[i].y
    }
    return {coords,active:sim.alpha()>sim.alphaMin()}
  }
}
