import {paint,nebula} from './assembly-renderer.js'
import {assemblyMotion} from './assembly-motion.js'

export function assemblyCanvas(sky,{select,expand,collapse,point,drill}){
  const $=s=>sky.querySelector(s)
  const canvas=$('.network'),hint=$('.hint'),output=$('output')
  let graph,hover=-1,drag,motion,move,frame,backTimer,pendingCenter,hit=()=>-1
  const view={w:0,h:0,zoom:1,panX:0,panY:0}
  const home=()=>Object.assign(view,{zoom:1,panX:0,panY:0})
  function draw(){
    if(!graph?.current||!graph.ready)return
    hit=paint(sky,graph,view,hover)
    const zoom=Math.round(view.zoom*100)+'%'
    if(output.textContent!==zoom)output.textContent=zoom
  }
  function schedule(){
    if(!frame)frame=requestAnimationFrame(time=>{frame=0;motion?.tick(time);draw()})
  }
  function pointAt(id){
    hover=id
    hint.hidden=true
    point(id)
    schedule()
  }
  function resize(){
    const {width,height}=canvas.getBoundingClientRect()
    if(!width||!height||width===view.w&&height===view.h)return
    const dpr=Math.min(devicePixelRatio||1,2)
    canvas.width=Math.round(width*dpr);canvas.height=Math.round(height*dpr)
    canvas.getContext('2d').setTransform(dpr,0,0,dpr,0,0)
    view.w=width;view.h=height
    clearTimeout(backTimer)
    backTimer=setTimeout(()=>nebula($('.universe'),width,height),50)
    if(graph)run(graph)
  }
  function run(next){
    graph=next
    motion?.dispose()
    motion=null
    graph.ready=false
    hit=()=>-1;drag=null;pendingCenter=null
    canvas.style.cursor='grab'
    home();pointAt(-1)
    const {w,h}=view
    if(!w||!h||!graph.current){
      canvas.getContext('2d').clearRect(0,0,w,h)
      $('.waiting').hidden=true
      return
    }
    const items=[...graph.nodes.values()].sort((a,b)=>b.lines-a.lines||a.i-b.i)
    const max=Math.max(1,items[0].lines)
    for(const n of items)n.radius=5+34*Math.sqrt(n.lines/max)
    const spec={points:items.map(n=>[n.i,n.radius,graph.expanded.has(n.group)]),
      links:graph.edges,aspect:w/h,center:next.focus?graph.current.i:-1}
    let scale,offsetX,offsetY
    function update(coords,pending){
      // Fit once. Re-fitting during a drag would move the camera under the pointer.
      if(!graph.ready){
        const pad=w<426?105:62,bottom=w<426?100:75
        let left=Infinity,right=-Infinity,top=Infinity,low=-Infinity
        items.forEach(({radius:r},i)=>{
          const x=coords[i*2],y=coords[i*2+1]
          left=Math.min(left,x-r);right=Math.max(right,x+r)
          top=Math.min(top,y-r);low=Math.max(low,y+r)
        })
        scale=Math.min(1.65,Math.max(.01,(w-96)/(right-left)),Math.max(.01,(h-pad-bottom)/(low-top)))
        offsetX=(w-(left+right)*scale)/2
        offsetY=(h+pad-bottom-(top+low)*scale)/2
        const density=Math.max(.54,Math.min(1,Math.sqrt(55/items.length)))
        for(const n of items)n.r=Math.max(1.8,n.radius*scale*density)
        graph.ready=true
        $('.waiting').hidden=true
      }
      items.forEach((n,i)=>{
        if(n.i===pending||n===drag?.node&&drag.moved)return
        n.x=coords[2*i]*scale+offsetX
        n.y=coords[2*i+1]*scale+offsetY
      })
      if(pendingCenter)center(pendingCenter)
    }
    $('.waiting').hidden=false
    motion=assemblyMotion(spec,update,schedule)
    move=(n,release)=>motion.move(n.i,(n.x-offsetX)/scale,(n.y-offsetY)/scale,release)
  }
  function center(node){
    if(!graph.ready){pendingCenter=node;return}
    pendingCenter=null
    view.panX=(view.w/2-node.x)*view.zoom
    view.panY=(view.h/2-node.y)*view.zoom
    schedule()
  }
  function magnify(f,x=view.w/2,y=view.h/2,fromButton=false){
    if(!graph?.ready)return
    const old=view.zoom
    if(f<1&&old<=.84&&drill()){collapse();return}
    const z=Math.min(18,Math.max(.45,old*f))
    const target=graph.nodes.get(fromButton?graph.current.i:hit(x,y,24))
    if(f>1&&z>=1.6&&target?.members){expand(target.i);return}
    view.zoom=z
    view.panX=(view.panX+view.w/2-x)*z/old+x-view.w/2
    view.panY=(view.panY+view.h/2-y)*z/old+y-view.h/2
    pointAt(-1)
  }
  function local(e){
    const bounds=canvas.getBoundingClientRect()
    return [e.clientX-bounds.left,e.clientY-bounds.top]
  }
  canvas.onwheel=e=>{
    e.preventDefault()
    const delta=e.deltaY*(e.deltaMode===0?1:16)
    magnify(Math.exp(-Math.max(-.27,Math.min(.27,delta*.003))),...local(e))
  }
  canvas.onpointerdown=e=>{
    if(e.button!==0||drag||!graph?.ready)return
    const [x,y]=local(e),i=hit(x,y),node=graph.nodes.get(i)
    drag={i,node,id:e.pointerId,x,y,px:view.panX,py:view.panY,ox:node?.x,oy:node?.y,moved:false}
    canvas.setPointerCapture(e.pointerId)
    pointAt(-1)
  }
  canvas.onpointermove=e=>{
    const [x,y]=local(e)
    if(drag){
      if(e.pointerId!==drag.id)return
      const dx=x-drag.x,dy=y-drag.y
      if(Math.hypot(dx,dy)>3)drag.moved=true
      if(!drag.moved)return
      canvas.style.cursor='grabbing'
      const n=drag.node
      if(!n){view.panX=drag.px+dx;view.panY=drag.py+dy}
      else{
        n.x=drag.ox+dx/view.zoom;n.y=drag.oy+dy/view.zoom
        move(n,false)
      }
      schedule();return
    }
    const i=hit(x,y)
    if(i===hover)return
    pointAt(i)
    canvas.style.cursor=i<0?'grab':'pointer'
    if(i<0)return
    const n=graph.nodes.get(i),desc=document.createElement('small')
    hint.textContent=n.name
    desc.textContent=n.lines.toLocaleString('en-US')+' lines · '+n.files+' files'+(n.members?' · '+n.children.length+' assemblies':'')
    hint.append(desc);hint.hidden=false
    hint.style.left=Math.max(5,Math.min(view.w-hint.offsetWidth-6,x+17))+'px'
    hint.style.top=Math.max(6,y-hint.offsetHeight-15)+'px'
  }
  function finish(e){
    if(!drag||drag.id!==e.pointerId)return
    const {i,moved,node}=drag;drag=null;canvas.style.cursor='grab'
    if(moved&&node)move(node,true)
    if(!moved&&i>=0&&e.type==='pointerup')select(i)
  }
  canvas.onpointerup=canvas.onpointercancel=canvas.onlostpointercapture=finish
  canvas.onpointerleave=()=>{if(!drag)pointAt(-1)}
  canvas.ondblclick=e=>{
    const id=hit(...local(e))
    if(id>=0)expand(id)
  }
  const observer=new ResizeObserver(resize)
  const themeObserver=new MutationObserver(schedule)
  themeObserver.observe(document.documentElement,{attributes:true,attributeFilter:['data-theme']})
  resize()
  observer.observe(sky)
  return {run,pointAt,center,draw,zoom:f=>magnify(f,view.w/2,view.h/2,true),dispose(){
    motion?.dispose();observer.disconnect();themeObserver.disconnect();clearTimeout(backTimer);cancelAnimationFrame(frame)
  }}
}
