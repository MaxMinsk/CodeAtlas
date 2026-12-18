// The editor behind the review can be on a different commit. Never resolve a
// token through its symbol cache: numeric IDs only belong to one snapshot.
export function reviewNavigation({params,path,current,request,getStatus,jump,esc,icon,snippet}){
  const sha=params.id
  const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms))
  const check=()=>{
    if(!current())throw Error('The review changed. Refresh to load its symbols.')
  }
  async function prepare(report){
    while(current()){
      if(getStatus().stats.monitor?.building&&getStatus().stats.monitor.target!==sha){
        report('Waiting for index…')
        await pause(1000)
        continue
      }
      try{
        await request('revision',params,{})
        return
      }catch(error){
        if(error.status!==409||!error.message.includes('Another revision is indexing'))throw error
        report('Waiting for index…')
        await pause(1500)
      }
    }
  }
  async function load(report){
    const base=getStatus()
    // Give quick file/PR switches a chance to settle before starting a build.
    if(sha!==base.sha&&(base.stats.monitor?.target!==sha||base.stats.monitor.failed)){
      await pause(250)
      check()
      await prepare(report)
    }
    let retried=false
    while(true){
      check()
      let state
      try{
        // Passing sha avoids downloading the entire repository file list.
        state=await request('status',{revision:sha,sha})
      }catch(error){
        if(error.status!==410||retried)throw error
        retried=true
        await prepare(report)
        continue
      }
      check()
      if(state.stats.serverId!==base.stats.serverId)throw Error('Server restarted. Refresh the review.')
      if(state.stats.error)throw Error(state.stats.error)
      if(state.ready){
        if(state.sha!==sha)throw Error('The snapshot changed. Refresh this review.')
        break
      }
      report('Indexing '+Math.floor(state.stats.overall)+'%')
      await pause(850)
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
