import {addLineActions,placeMenu,reviewMenu} from './line-menu.js'
import {shortcut} from './editor-keys.js'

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
    const current=interest={id:params.id,order:++order,controller:new AbortController(),task:null,accepted:false}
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
export async function readyRevision({params,current,request,getStatus,queue,onMonitor},report){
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
  async function wait(){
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
        return
      }
      report(indexLabel(item)||(state.stats.busy?'Indexing '+Math.floor(state.stats.overall)+'%':'Waiting for index…'))
      await pause(450)
    }
  }
  await wait()
  check()
}

export function reviewNavigation({params,path,current,request,getStatus,jump,esc,icon,snippet,queue,onMonitor,githubLink}){
  const sha=params.id
  async function load(report){
    const base=getStatus()
    await readyRevision({params,current,request,getStatus,queue,onMonitor},report)
    const data=await request('file',{path,sha,blame:false})
    if(!current())throw Error('The review changed. Refresh to load its symbols.')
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

  return {load,activate:symbolActions({path,current,jump,esc,icon,snippet,githubLink,sha,
    resolve:id=>request('symbol/'+id,{sha})})}
}

export function symbolActions({path,current,jump,esc,icon,snippet,githubLink,sha,resolve}){
  let latest=0
  async function activate({id,action,element,line,extraActions}){
    if(!current())return
    const serial=++latest
    const popup=reviewMenu('Symbol actions')
    function show(html,list=false){
      popup.classList.toggle('rv-matches',list)
      popup.innerHTML=html
      if(!list){
        addLineActions(popup,path,line,githubLink?.(line,false))
        extraActions?.(popup)
      }
      if(!popup.open){
        document.body.append(popup)
        popup.showModal()
      }
      popup.scrollTop=0
      const rect=element.getBoundingClientRect()
      placeMenu(popup,list?(innerWidth-popup.offsetWidth)/2:rect.left,list?innerHeight*.13:rect.bottom+6)
      const first=popup.querySelector('button:not([data-dismiss])')
      if(first instanceof HTMLButtonElement)first.focus({preventScroll:true})
    }
    function follow(hit,action){
      popup.close()
      if(current())return jump(hit,action)
    }
    let symbol
    try{
      symbol=await resolve(id)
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
      if(key==='definition')return follow(symbol.declaration,key)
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
      (key==='definition'?'':' ('+symbol[key].length+')')+'<kbd>'+shortcut(keys)+'</kbd></button>').join(''))
    popup.querySelectorAll('[data-symbol-action]').forEach(button=>{
      if(!(button instanceof HTMLButtonElement))return
      button.onclick=()=>choose(button.dataset.symbolAction)
    })
    popup.onkeydown=event=>{
      if((event.ctrlKey||event.metaKey)&&event.code==='KeyB'||event.key==='F12'||event.altKey&&event.key==='F7'){
        event.preventDefault()
        choose(event.shiftKey||event.key==='F7'?'usages':'definition')
      }
    }
  }
  return activate
}
