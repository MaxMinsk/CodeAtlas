// Keep the preferred width independent of temporary window size constraints.
const key='atlas.commitPaneWidth'
const minimum=260

/** @param {HTMLElement} layout */
export function attachCommitPane(layout){
  const side=layout.querySelector('.rv-side')
  const list=layout.querySelector('.rv-list')
  const grip=document.createElement('div')
  grip.className='cl-grip'
  grip.tabIndex=0
  grip.role='separator'
  grip.setAttribute('aria-orientation','vertical')
  grip.setAttribute('aria-controls',list.id)
  grip.setAttribute('aria-label','Commit history width')
  grip.title='Drag to resize commit history · Double-click to reset'
  side.append(grip)

  let preferred=0,width=0,maximum=0,drag
  try{
    const saved=Number(localStorage.getItem(key))
    if(Number.isFinite(saved)&&saved>=minimum)preferred=saved
  }catch{}

  // A wider title can wrap onto fewer lines. Keep the same commit in view.
  function anchor(){
    const top=list.getBoundingClientRect().top
    for(const item of list.querySelectorAll('[data-commit-id]')){
      const box=item.getBoundingClientRect()
      if(box.bottom>top)return {item,fraction:(box.top-top)/box.height}
    }
  }
  const clamp=value=>Math.round(Math.max(minimum,Math.min(maximum,value)))
  function render(value,mark){
    width=clamp(value||Math.max(284,Math.min(380,layout.clientWidth*.24)))
    layout.style.setProperty('--commit-width',width+'px')
    grip.setAttribute('aria-valuenow',String(width))
    grip.setAttribute('aria-valuetext',width+' pixels')
    if(mark?.item.isConnected){
      const box=mark.item.getBoundingClientRect()
      list.scrollTop+=box.top-list.getBoundingClientRect().top-mark.fraction*box.height
    }
  }
  function fit(){
    const total=layout.clientWidth
    if(total<850)return
    // Below 1081px the changed-file tree is an overlay.
    maximum=Math.floor(Math.min(total*.6,total-(total>1080?560:430)))
    grip.setAttribute('aria-valuemin',String(minimum))
    grip.setAttribute('aria-valuemax',String(maximum))
    render(drag?width:preferred,anchor())
  }
  function save(value){
    preferred=value
    try{
      if(value)localStorage.setItem(key,String(value))
      else localStorage.removeItem(key)
    }catch{}
  }
  function finish(commit){
    if(!drag)return
    const {id,mark,start}=drag
    drag=null
    layout.classList.remove('cl-resizing')
    if(grip.hasPointerCapture(id))grip.releasePointerCapture(id)
    if(!commit)render(preferred,mark)
    else if(width!==start)save(width)
  }
  grip.onpointerdown=e=>{
    if(e.button!==0||drag||!e.isPrimary)return
    e.preventDefault()
    grip.setPointerCapture(e.pointerId)
    drag={id:e.pointerId,x:e.clientX,start:width,mark:anchor()}
    layout.classList.add('cl-resizing')
  }
  grip.onpointermove=e=>{
    if(e.pointerId===drag?.id)render(drag.start+e.clientX-drag.x,drag.mark)
  }
  grip.onpointerup=e=>{if(e.pointerId===drag?.id)finish(true)}
  grip.onpointercancel=grip.onlostpointercapture=e=>{if(e.pointerId===drag?.id)finish(false)}
  grip.ondblclick=()=>{save(0);render(0,anchor())}
  grip.onkeydown=e=>{
    if(e.altKey||e.ctrlKey||e.metaKey||drag)return
    const step=e.shiftKey?48:16
    const value={ArrowLeft:width-step,ArrowRight:width+step,Home:minimum,End:maximum,Enter:0}[e.key]
    if(value===undefined)return
    e.preventDefault()
    render(value,anchor())
    save(value?width:0)
  }
  fit()
  const observer=new ResizeObserver(fit)
  observer.observe(layout)
  return ()=>observer.disconnect()
}
