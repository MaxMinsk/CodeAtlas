// One scrollport for a PR. Keep a measured spacer for each distant file so
// jumping or scrolling back does not require loading the preceding patches.
export function reviewStream(port,files,{render,activate,remember,compact,label='Pull request changes'}){
  const loaded=new Map()
  let status
  const slots=files.map((file,index)=>{
    const node=document.createElement('section')
    node.className='rv-slot'
    node.dataset.slot=index
    node.setAttribute('aria-label',file.path)
    const estimated=Math.min(1800,150+22*((file.additions||0)+(file.deletions||0)))
    const slot={node,index,height:estimated}
    placeholder(slot)
    return slot
  })
  let order=[],active,origin=0,frame,closed=false,folded=false,scrolled=false,lastStart=0
  const life=new AbortController()
  const opts={signal:life.signal}
  port.classList.remove('rd-host')
  port.classList.add('rv-stream')
  port.tabIndex=0
  port.setAttribute('aria-label',label)
  function stabilize(){
    // Source analysis and comments may resize earlier files after a jump.
    if(active?.node.isConnected && port.clientHeight){
      const next=active.node.offsetTop, last=order.at(-1).node.offsetTop
      // A drag to the end may still be waiting for its scroll event when
      // the previous screen's asynchronous comparisons change height.
      if(lastStart && port.scrollTop>=lastStart-1 && last!==lastStart)
        port.scrollTop+=last-lastStart
      else if(origin!==next)port.scrollTop+=next-origin
      lastStart=last
      origin=next
    }
  }
  const observer=new ResizeObserver(()=>{stabilize();schedule()})
  observer.observe(port)
  // An inline expansion may scroll past the former end of the list to
  // keep the change in view. Record that new end before ResizeObserver
  // can mistake the adjustment for a scrollbar drag to the last file.
  port.addEventListener('click',event=>{
    if(active?.node.contains(event.target))lastStart=order.at(-1).node.offsetTop
  },opts)
  port.addEventListener('scroll',()=>{
    scrolled=true
    // Lock the bottom edge immediately. A neighbour can finish loading
    // between the scroll event and the next animation frame.
    if(order.length&&port.scrollTop>0&&port.scrollHeight-port.scrollTop-port.clientHeight<=1)
      select(order.at(-1))
    if(!folded&&port.scrollTop>=32){folded=true;compact()}
    schedule()
  },opts)
  for(const type of ['click','contextmenu','focusin']){
    port.addEventListener(type,event=>{
      const node=event.target.closest('.rv-slot')
      if(node)select(slots[+node.dataset.slot])
    },{...opts,capture:true})
  }
  function placeholder(slot){
    const title=document.createElement('div')
    title.className='rv-placeholder clip'
    title.textContent=files[slot.index].path
    slot.node.replaceChildren(title)
    slot.node.style.height=slot.height+'px'
  }
  function select(slot,force=false){
    if(!force && slot===active)return
    active?.node.classList.remove('rv-active-file')
    active=slot
    if(slot){
      slot.node.classList.add('rv-active-file')
      origin=slot.node.offsetTop
      lastStart=order.at(-1).node.offsetTop
      slot.visible?.()
    }
    activate(slot?.index??-1,slot?.view)
  }
  function release(slot){
    const {node,index}=slot
    if(!loaded.has(index))return
    if(slot.view){
      slot.height=node.offsetHeight||slot.height
      slot.folds=slot.view.folds()
      slot.left=node.querySelector('.rd-scroll')?.scrollLeft
    }
    observer.unobserve(node)
    slot.controller.abort()
    slot.visible?.()
    loaded.delete(index)
    slot.view=slot.task=null
    node.classList.remove('rd-host')
    placeholder(slot)
  }
  function mount(slot,position,draft){
    if(slot.task)return slot.task
    const {index,node}=slot
    const controller=slot.controller=new AbortController()
    slot.ready=new Promise(resolve=>{slot.visible=resolve})
    if(slot===active)slot.visible()
    loaded.set(index,slot)
    observer.observe(node)
    slot.task=render(index,position,draft,node,controller.signal,slot).then(view=>{
      if(controller.signal.aborted)return
      slot.view=view
      node.style.height=''
      if(slot.left && view)node.querySelector('.rd-scroll').scrollLeft=slot.left
      if(slot===active)activate(index,view)
      schedule()
      return view
    })
    return slot.task
  }
  function schedule(){
    if(!closed&&!frame)frame=requestAnimationFrame(update)
  }
  function update(){
    frame=0
    if(!order.length||!port.clientHeight||closed)return
    // A scroll event can precede ResizeObserver during async rendering or
    // when the file tree changes width. Account for the shift before hit testing.
    stabilize()
    const top=port.scrollTop,height=port.clientHeight
    const end=top+height
    // Find the header that passed the top edge, even after a scrollbar drag.
    let lo=0,hi=order.length
    while(lo<hi){
      const mid=(lo+hi)>>1
      if(order[mid].node.offsetTop<=top+2)lo=mid+1
      else hi=mid
    }
    const first=Math.max(0,lo-1)
    if(scrolled||!active)select(order[first])
    scrolled=false
    for(const slot of loaded.values()){
      if(slot===active||slot.node.dataset.dirty==='true'||slot.node.querySelector('.rd-input'))continue
      const y=slot.node.offsetTop
      if(y>end+height*1.5 || y+slot.node.offsetHeight<top-height*1.5)release(slot)
    }
    const near=[]
    for(let i=first;i<order.length&&order[i].node.offsetTop<end+height*.6;i++)near.push(order[i])
    if(first>0 && top-order[first].node.offsetTop<height*.6)near.push(order[first-1])
    // Don't issue a request per file on large Git-backed PRs.
    let pending=Array.from(loaded.values()).filter(slot=>slot.node.style.height).length
    for(const slot of near){
      if(!slot.task){
        if(pending>=3 && slot!==active)break
        mount(slot)
        pending++
      }
      if(slot.node.offsetTop<end)slot.visible()
    }
  }
  function sync(indices){
    if(order.length===indices.length&&order.every((slot,n)=>slot.index===indices[n]))return
    const offset=active?Math.max(0,port.scrollTop-origin):0
    const keep=new Set(indices)
    const from=order.indexOf(active)
    const neighbour=from>=0 && !keep.has(active.index) &&
      (order.slice(from+1).find(s=>keep.has(s.index))||order.slice(0,from).findLast(s=>keep.has(s.index)))
    for(const slot of loaded.values())if(!keep.has(slot.index))release(slot)
    order=indices.map(i=>slots[i])
    const fragment=document.createDocumentFragment()
    for(const slot of order)fragment.append(slot.node)
    if(!order.length){
      const empty=document.createElement('p')
      empty.className='rv-note'
      empty.textContent='No files match the current filters.'
      fragment.append(empty)
    }
    port.replaceChildren(fragment)
    const next=keep.has(active?.index)?active:neighbour||order[0]
    port.scrollTop=next?next.node.offsetTop+(next===active?offset:0):0
    select(next,true)
    schedule()
  }
  async function jump(i,position,draft,restore=0,reload=false){
    const slot=slots[i]
    if(!slot?.node.isConnected)return
    if(reload||draft)release(slot)
    port.scrollTop=slot.node.offsetTop
    select(slot,true)
    const view=await mount(slot,position,draft)
    if(slot!==active||closed||!view)return
    if(position?.line&&!draft)view.focusLine(position.line,position.side,{center:!position.saved})
    if((position?.saved||restore)&&!draft){
      // Wait for the original full-file height before clamping a saved offset.
      if(view.restoring){
        await view.restoring
        if(slot!==active||closed||slot.view!==view)return
      }
      port.scrollTop=slot.node.offsetTop+Math.min(restore,Math.max(0,slot.node.offsetHeight-1))
      if(position?.saved)slot.node.querySelector('.rd-scroll').scrollLeft=position.saved.left
    }
    schedule()
  }
  function save(){
    if(!active?.view)return
    remember(active.index,{scrollTop:Math.max(0,port.scrollTop-active.node.offsetTop),
      scrollLeft:active.node.querySelector('.rd-scroll').scrollLeft},active.view.folds())
  }
  function dispose(){
    closed=true
    life.abort()
    cancelAnimationFrame(frame)
    observer.disconnect()
    for(const slot of loaded.values()){slot.controller.abort();slot.visible()}
    loaded.clear()
    port.replaceChildren()
    port.classList.remove('rv-stream')
    port.removeAttribute('tabindex')
    port.removeAttribute('aria-label')
  }
  return {sync,jump,save,dispose,
    // All files in this stream belong to the same immutable review revision.
    status(load){return status??=load().finally(()=>{status=null})},
    each(fn){for(const slot of loaded.values())if(slot.view)fn(slot.view,slot.index)}}
}
