import DOMPurify from 'dompurify'
import mermaid from 'mermaid'
// This document runs in an opaque-origin, network-isolated sandbox.
// Render once, with no bindings, user-supplied config, HTML labels or callbacks.
mermaid.initialize({startOnLoad:false,theme:'dark',securityLevel:'strict',suppressErrorRendering:true,
  htmlLabels:false,flowchart:{htmlLabels:false},maxTextSize:30000,maxEdges:400,fontFamily:'system-ui'})
let rendered=false
addEventListener('message',async({source, data})=>{
  if(rendered||source!==parent||parent===window||data?.type!=='codeatlas-mermaid')return
  rendered=true
  const {diagram,id}=data
  function reply(height,error){parent.postMessage({type:'codeatlas-mermaid-result',id,height,error},'*')}
  try{
    if(typeof diagram!=='string'||!diagram.trim()||diagram.length>30000||/%%\s*\{|^\s*---|^\s*click\s|\b(?:href|callback|call)\s|<\s*(?:script|style|image|a|foreignObject)\b/mi.test(diagram))throw Error()
    const {svg}=await mermaid.render('atlasDiagram',diagram)
    const fragment=DOMPurify.sanitize(svg,{USE_PROFILES:{svg:true,svgFilters:true},RETURN_DOM_FRAGMENT:true,
      FORBID_TAGS:['a','script','foreignObject','image','animate','set','animateTransform','animateMotion'],
      FORBID_ATTR:['href','xlink:href','src','target','tabindex']})
    const root=fragment.querySelector('svg')
    if(!root||!root.viewBox.baseVal.width)throw Error()
    document.body.replaceChildren(root)
    root.style.width='100%'
    root.style.height='auto'
    root.style.display='block'
    root.style.margin='0 auto'
    const resize=()=>reply(Math.ceil(root.getBoundingClientRect().height)+2)
    new ResizeObserver(resize).observe(root)
    resize()
  }catch{
    document.body.replaceChildren()
    reply(0,'Unable to render this diagram safely.')
  }
})
