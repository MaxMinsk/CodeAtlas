export function indexLabel(item){
  if(!item)return ''
  switch(item.state){
    case 'preparing':return 'Preparing'
    case 'queued':return item.position?'Queued · '+item.position:'Queued'
    case 'indexing':return 'Indexing '+Math.floor(item.progress)+'%'
    case 'ready':return 'Indexed'
    case 'failed':return 'Index failed'
    default:return ''
  }
}

// Share one speculative admission while moving between files of a review.
// Explicit opens get their own order since they must survive closing the diff.
export function reviewQueue(request,client=Array.from(crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,'0')).join('')){
  let order=0,interest,explicit
  function release(){
    const old=interest
    if(!old)return
    interest=null
    old.controller.abort()
    void request('revision/release',{id:old.id,client,order:old.order},{}).catch(()=>{})
  }
  async function prepare(params){
    // The user may open code before the delayed speculative request starts.
    // Do not let a later speculative POST supersede that explicit open.
    if(explicit?.id===params.id)return explicit.task
    if(!params.keepSource){
      const open=explicit={id:params.id,task:request('revision',{...params,client,order:++order},{})}
      try{return await open.task}
      finally{if(explicit===open)explicit=null}
    }
    if(interest?.id===params.id)return interest.task
    release()
    const current=interest={id:params.id,order:++order,controller:new AbortController()}
    try{
      current.task=request('revision',{...params,client,order:current.order},{},current.controller.signal)
      const result=await current.task
      current.accepted=true
      return result
    }catch(error){
      if(interest===current)interest=null
      throw error
    }
  }
  return {prepare,release,forget(id){if(interest?.id===id&&interest.accepted)release()}}
}

// The editor behind the review can be on a different commit. Never resolve a
// token through its symbol cache: numeric IDs only belong to one snapshot.
export function reviewNavigation({params,path,current,request,getStatus,jump,esc,icon,snippet,queue,onMonitor}){
  const sha=params.id
  const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms))
  const check=()=>{
    if(!current())throw Error('The review changed. Refresh to load its symbols.')
  }
  async function prepare(report){
    while(current()){
      try{
        const admission={...params,keepSource:true}
        if(queue)await queue.prepare(admission)
        else await request('revision',admission,{})
        return
      }catch(error){
        if(error.status!==409||!error.retryable)throw error
        report('Waiting for index…')
        await pause(1500)
      }
    }
  }
  async function load(report){
    const base=getStatus()
    // A different SHA in the monitor may just be a background build. Check
    // the local pool before asking GitHub to validate a new admission.
    let retried=false
    while(true){
      check()
      let state
      try{
        // Passing sha avoids downloading the entire repository file list.
        state=await request('status',{revision:sha,sha})
      }catch(error){
        if(error.status!==410)throw error
      }
      check()
      if(state&&state.stats.serverId!==base.stats.serverId)throw Error('Server restarted. Refresh the review.')
      if(state?.stats.monitor)onMonitor?.(state.stats.monitor)
      const item=state?.stats.monitor?.items?.find(s=>s.sha===sha)
      if((!state?.ready||state.stats.error)&&!retried&&sha!==base.sha){
        retried=true
        if(!state||state.stats.error)queue?.forget(sha)
        if(!state)await pause(180)
        check()
        report(indexLabel(state?.stats.error?null:item)||'Preparing navigation…')
        await prepare(report)
        continue
      }
      if(!state)throw Error('The revision was evicted. Reopen this file to refresh.')
      if(state.stats.error)throw Error(state.stats.error)
      if(state.ready){
        if(state.sha!==sha)throw Error('The snapshot changed. Refresh this review.')
        break
      }
      report(indexLabel(item)||(state.stats.busy?'Indexing '+Math.floor(state.stats.overall)+'%':'Waiting for index…'))
      await pause(450)
    }
    const data=await request('file',{path,sha,blame:false})
    check()
    if(data.pending||data.path!==path)throw Error('File not ready for navigation.')
    // The background PR monitor must not evict a snapshot under active review.
    if(sha!==base.sha){
      const keep=setInterval(async()=>{
        if(!current())return clearInterval(keep)
        if(!document.hidden){
          try{await request('status',{revision:sha,sha})}catch{clearInterval(keep)}
        }
      },25000)
    }
    return data
  }

  let latest=0
  async function activate({id,action,element}){
    if(!current())return
    const serial=++latest
    const popup=document.createElement('dialog')
    popup.className='rv-symbols'
    popup.setAttribute('aria-label','Symbol actions')
    popup.addEventListener('close',()=>popup.remove(),{once:true})
    popup.addEventListener('click',event=>{
      if(event.target===popup||event.target.closest('[data-dismiss]'))popup.close()
    })
    function show(html,list=false){
      popup.classList.toggle('rv-matches',list)
      popup.innerHTML=html
      if(!popup.open){
        document.body.append(popup)
        popup.showModal()
      }
      popup.scrollTop=0
      const rect=element.getBoundingClientRect()
      popup.style.left=(list?(innerWidth-popup.offsetWidth)/2:Math.max(6,Math.min(innerWidth-popup.offsetWidth-6,rect.left)))+'px'
      popup.style.top=(list?innerHeight*.13:Math.max(6,Math.min(innerHeight-popup.offsetHeight-6,rect.bottom+6)))+'px'
      popup.querySelector('button:not([data-dismiss])')?.focus({preventScroll:true})
    }
    function follow(hit){
      popup.close()
      if(current())return jump(hit)
    }
    let symbol
    try{
      symbol=await request('symbol/'+id,{sha})
    }catch{
      if(current()&&serial===latest)show('<div class="pad">Symbols unavailable. Reopen this file to refresh.</div><button data-dismiss>Close</button>')
      return
    }
    if(!current()||serial!==latest||!element.isConnected)return
    const actions=[
      ['definition','Go to Declaration','corner-down-left','Ctrl B'],
      ['usages','Find Usages','search','Alt F7'],
      ['implementations','Implementations','list-tree',''],
      ['calls','Outgoing Calls','network','']
    ]
    const title='<div class="clip rv-signature" title="'+esc(symbol.signature)+'">'+esc(symbol.signature)+'</div>'
    function choose(key){
      if(key==='definition')return follow(symbol.declaration)
      const hits=symbol[key]
      const label=actions.find(a=>a[0]===key)[1]
      show('<div class="bar"><strong>'+label+' ('+hits.length+')</strong>'+title+
        '<span class="spacer"></span><code>'+esc(sha.slice(0,8))+'</code><button data-dismiss aria-label="Close results">'+icon('x')+'</button></div>'+
        '<div class="rv-hit-list">'+(hits.length?'':'<div class="pad muted">No results in this snapshot.</div>')+'</div>',true)
      const list=popup.querySelector('.rv-hit-list')
      let count=0
      function append(){
        const end=Math.min(hits.length,count+80)
        for(;count<end;count++){
          const hit=hits[count],button=document.createElement('button')
          button.title=hit.file+':'+hit.line
          button.innerHTML='<span class="clip">'+esc(button.title)+'</span><code class="clip">'+snippet(hit)+'</code>'
          button.onclick=()=>follow(hit)
          list.append(button)
        }
        if(count<hits.length){
          const more=document.createElement('button')
          more.textContent='Show more ('+(hits.length-count)+' remaining)'
          more.onclick=()=>{more.remove();append()}
          list.append(more)
        }
      }
      append()
      list.querySelector('button')?.focus({preventScroll:true})
    }
    if(action!=='menu')return choose(action)
    show(title+actions.map(([key,label,glyph,keys])=>
      '<button data-symbol-action="'+key+'">'+icon(glyph)+label+
      (key==='definition'?'':' ('+symbol[key].length+')')+'<kbd>'+keys+'</kbd></button>').join(''))
    popup.querySelectorAll('[data-symbol-action]').forEach(button=>{
      button.onclick=()=>choose(button.dataset.symbolAction)
    })
    popup.onkeydown=event=>{
      if((event.ctrlKey||event.metaKey)&&event.code==='KeyB'||event.key==='F12'||event.altKey&&event.key==='F7'){
        event.preventDefault()
        choose(event.shiftKey||event.key==='F7'?'usages':'definition')
      }
    }
  }
  return {load,activate}
}
