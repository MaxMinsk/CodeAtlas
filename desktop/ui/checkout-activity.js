export function orderedProjects(projects,activity){
  const rows=new Map(projects.map(p=>[p.path,p]))
  for(const project of projects){
    for(const item of activity.get(project.path)||[]){
      if(!rows.has(item.path))rows.set(item.path,{...project,branch:'HEAD',path:item.path,linked:true})
      rows.set(item.path,{...rows.get(item.path),checkout:item})
    }
  }
  const all=[...rows.values()]
  const recent=all.filter(p=>p.checkout?.changed>Date.now()/1000-7*86400)
    .sort((a,b)=>b.checkout.changed-a.checkout.changed).slice(0,3)
  return [...recent,...all.filter(p=>!recent.includes(p))]
}

export function lastChange(timestamp){
  if(!timestamp)return ''
  const delta=Math.max(0,Date.now()/1000-timestamp)
  if(delta<60)return 'now'
  if(delta<3600)return Math.floor(delta/60)+'m ago'
  if(delta<86400)return Math.floor(delta/3600)+'h ago'
  return Math.floor(delta/86400)+'d ago'
}

// Status can be slow in Unity checkouts. Show saved projects first and limit
// concurrent processes. Avoid moving a row underneath a click or keyboard focus.
export function trackCheckouts({invoke,projects,list,render}){
  const activity=new Map()
  let reading=false,queued=false,pending,timer
  function apply(){
    if(!pending||list.matches(':hover')||list.contains(document.activeElement))return
    activity.clear()
    for(const [key,value] of pending)activity.set(key,value)
    pending=null
    render()
  }
  list.addEventListener('pointerleave',apply)
  list.addEventListener('focusout',()=>setTimeout(apply))
  async function refresh(){
    if(reading){queued=true;return}
    if(document.hidden||!projects().length)return
    reading=true
    const todo=projects().map(p=>p.path)
    const result=new Map(),seen=new Set()
    async function worker(){
      while(todo.length){
        const path=todo.shift()
        if(seen.has(path))continue
        try{
          const items=await invoke('checkout_activity',{path})
          if(!Array.isArray(items))continue
          result.set(path,items)
          for(const item of items)seen.add(item.path)
        }catch{/* Saved projects remain available on a missing or slow volume. */}
      }
    }
    try{await Promise.all([worker(),worker()]);pending=result;apply()}
    finally{reading=false;if(queued){queued=false;schedule()}}
  }
  function schedule(){
    clearTimeout(timer)
    timer=setTimeout(refresh,200)
  }
  window.addEventListener('focus',schedule)
  document.addEventListener('visibilitychange',schedule)
  setInterval(()=>{if(document.hasFocus())schedule()},60000)
  return {activity,schedule}
}
