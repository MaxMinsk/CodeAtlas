import {forceSimulation,forceLink,forceManyBody,forceCollide,forceX,forceY} from './vendor/graph-force.js'

// Calculate in world coordinates. Only the finished layout crosses the worker
// boundary. Node labels and source paths never enter the force simulation.
export function layout({points,links,aspect,center}){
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
  return nodes.map(n=>[n.id,n.x,n.y])
}
