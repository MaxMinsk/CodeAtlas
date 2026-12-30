// One scrollport for a PR. Keep a measured spacer for each distant file so
// jumping or scrolling back does not require loading the preceding patches.
export function reviewStream(port,files,{render,activate,remember,compact,preload=false,label='Pull request changes'}){
  const loaded=new Map()
  const lazy=preload&&files.some(file=>!file.patch&&!file.binary)
  let status
  const slots=files.map((file,index)=>{
    const node=document.createElement('section')
    node.className='rv-slot'
    node.dataset.slot=index
    node.setAttribute('aria-label',file.path)
    // Include the usual three lines around each side of a modified hunk.
    // Underestimating many small changes can outrun the Git request queue.
    const context=preload&&file.status==='modified'&&!file.binary?6:0
    const estimated=Math.min(1800,150+22*(context+(file.additions||0)+(file.deletions||0)))
    const slot={node,index,height:estimated}
    placeholder(slot)
    return slot
  })
  let order=[],active,origin=0,frame,closed=false,folded=false,scrolled=false,lastStart=0
  let previousTop=0,previousTime=0,velocity=0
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
      const shift=lastStart && port.scrollTop>=lastStart-1 && last!==lastStart?last-lastStart:next-origin
      // If the preceding file shrank, the browser may already have clamped
      // scrollTop to the new bottom. Do not apply the same movement twice.
      const clamped=shift<0&&next===last&&port.scrollHeight-port.scrollTop-port.clientHeight<=1
      if(shift&&!clamped){
        port.scrollTop+=shift
        previousTop+=shift
      }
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
  function release(slot,height){
    const {node,index}=slot
    if(!loaded.has(index))return
    if(slot.view){
      slot.height=height||node.offsetHeight||slot.height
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
  function update(time){
    frame=0
    if(!order.length||!port.clientHeight||closed)return
    // A scroll event can precede ResizeObserver during async rendering or
    // when the file tree changes width. Account for the shift before hit testing.
    stabilize()
    const top=port.scrollTop,height=port.clientHeight
    const end=top+height
    // Only predict continuous motion. A jump to a file or a scrollbar drag
    // should spend its request budget on the new viewport first.
    if(preload&&scrolled&&top!==previousTop){
      const distance=top-previousTop,elapsed=time-previousTime
      const speed=Math.abs(distance)<height && elapsed>0?distance/Math.min(50,elapsed):0
      velocity=velocity*speed>0&&elapsed<100?velocity*.4+speed*.6:speed
      previousTime=time
    }
    previousTop=top
    const ahead=Math.abs(velocity)
    // Inline patches need only a small lead over analysis. Git-backed
    // reviews need time for two sequential reads (patch, then symbols).
    const patchLead=Math.max(height*.6,lazy?Math.min(height*4.5,ahead*400):Math.min(height*2.5,ahead*250))
    const analysisLead=Math.min(height*2.2,ahead*220)
    // Find the header that passed the top edge, even after a scrollbar drag.
    let lo=0,hi=order.length
    while(lo<hi){
      const mid=(lo+hi)>>1
      if(order[mid].node.offsetTop<=top+2)lo=mid+1
      else hi=mid
    }
    const first=Math.max(0,lo-1)
    const visible=[],upcoming=[],distant=[]
    let last=first
    while(last<order.length&&order[last].node.offsetTop<end)visible.push(order[last++])
    // Read layout before changing any placeholders. Even a very long run of
    // collapsed files must not trigger an entire review's worth of requests.
    function neighbours(direction,lead,limit){
      let i=direction>0?last:first-1
      for(let n=0;n<limit&&i>=0&&i<order.length;n++,i+=direction){
        const distance=direction>0?order[i].node.offsetTop-end:top-order[i+1].node.offsetTop
        if(distance>=lead)break
        upcoming.push({slot:order[i],warm:direction*velocity>0&&distance<analysisLead&&n<4})
      }
    }
    const direction=velocity<0?-1:1
    neighbours(direction,patchLead,lazy?8:5)
    neighbours(-direction,height*.6,1)
    const keepAhead=Math.max(height*1.5,patchLead+height*.3)
    const nextActive=scrolled||!active?order[first]:active
    let pending=0
    for(const slot of loaded.values()){
      if(slot!==nextActive&&slot.node.dataset.dirty!=='true'&&!slot.node.querySelector('.rd-input')){
        const y=slot.node.offsetTop,h=slot.node.offsetHeight
        if(y>end+(direction>0?keepAhead:height*1.5)||y+h<top-(direction<0?keepAhead:height*1.5)){
          distant.push({slot,h})
          continue
        }
      }
      if(slot.node.style.height)pending++
    }
    select(nextActive)
    scrolled=false
    for(const {slot,h} of distant)release(slot,h)
    const budget=lazy&&ahead>4?4:3
    function prepare(slot,warm){
      if(!slot.task){
        if(pending>=budget && slot!==active)return
        mount(slot)
        pending++
      }
      if(warm)slot.visible()
    }
    for(const slot of visible)prepare(slot,true)
    for(const {slot,warm} of upcoming)prepare(slot,warm)
  }
  function sync(indices){
    if(order.length===indices.length&&order.every((slot,n)=>slot.index===indices[n]))return
    velocity=0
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
    previousTop=port.scrollTop
    select(next,true)
    schedule()
  }
  async function jump(i,position,draft,restore=0,reload=false){
    const slot=slots[i]
    if(!slot?.node.isConnected)return
    if(reload||draft)release(slot)
    port.scrollTop=slot.node.offsetTop
    previousTop=port.scrollTop
    velocity=0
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
      // A neighbour may have finished before its ResizeObserver callback.
      // Consume that shift before applying an absolute position.
      stabilize()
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
