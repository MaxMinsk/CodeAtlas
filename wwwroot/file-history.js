import {renderDiff} from './diff.js'
import {githubFileLink} from './line-menu.js'

const short=sha=>sha.slice(0,8)
const dateFormat=new Intl.DateTimeFormat('en',{month:'short',day:'numeric',year:'numeric'})
const date=value=>Number.isFinite(Date.parse(value))?dateFormat.format(new Date(value)):value

// Chunks may split a UTF-8 character or combine many complete records.
// Only the terminal record confirms the end of this page.
async function readPage(body,tip,append){
  const reader=body.getReader(),decoder=new TextDecoder()
  let buffer=''
  try{
    for(;;){
      const {value,done}=await reader.read()
      if(done)throw Error('History was interrupted. Retry to continue.')
      buffer+=decoder.decode(value,{stream:true})
      const lines=buffer.split('\n')
      buffer=lines.pop()
      const items=[]
      for(const line of lines){
        const record=JSON.parse(line)
        if(record.error){
          if(items.length)append(items)
          throw Error(record.error)
        }
        if(record.item)items.push(record.item)
        if(typeof record.more==='boolean')return {tip,items:record.items||items,more:record.more,boundary:record.boundary}
      }
      if(items.length)append(items)
    }
  }finally{await reader.cancel().catch(()=>{})}
}

// Keep the live editor or review underneath, including its scroll anchors,
// expanded context, active line and any unpublished comment composer.
export function openFileHistory({path,pull,previousPath,preferred,fromCode,status,request,viewMode,icon,esc,openCommit,openPull}){
  if(document.querySelector('#file-history[open]'))return
  const dialog=document.createElement('dialog')
  dialog.id='file-history'
  dialog.setAttribute('aria-label','File history for '+path)
  const find=s=>dialog.querySelector(s)
  const branch=pull?status.stats.mainBranch||status.stats.branch:status.stats.branch
  const through=preferred||pull?.head
  dialog.innerHTML='<div class="fh-bar">'+
    '<button class="fh-back" autofocus>'+icon('arrow-left')+'Back to '+(pull&&!fromCode?'review':'code')+'<kbd>Esc</kbd></button>'+
    '<i></i>'+icon('history')+'<strong>File history</strong><span class="fh-path" title="'+esc(path)+'">'+esc(path)+'</span>'+
    (pull?'<span class="fh-pr">PR #'+pull.number+'</span>':'')+'</div>'+
    '<section class="fh-side" aria-label="Versions">'+
    (pull?'<div class="fh-tabs" role="group" aria-label="History scope">'+
      '<button data-scope="pull" title="Only commits in PR #'+pull.number+'">In this PR</button>'+
      '<button data-scope="branch" title="'+esc(branch)+'">'+esc(branch)+'</button>'+
      '<button data-scope="full" title="Complete file history through '+esc(through)+'">History through '+esc(short(through))+'</button></div>':'')+
    '<div class="fh-filter"><label>'+icon('search')+'<input type="search" aria-label="Filter loaded versions" placeholder="Filter by message or SHA"></label>'+
    '<select class="fh-author" aria-label="Filter loaded versions by author"></select></div>'+
    '<div class="fh-total"></div><div class="fh-loading" hidden><span></span><button>Stop</button></div>'+
    '<div class="fh-scroll"><div class="fh-list"></div>'+
    '<button class="fh-more">Load earlier versions</button><div class="fh-boundary" role="status" hidden></div></div>'+
    '<div class="fh-tip"><kbd>Shift</kbd> + click a version to set From</div></section>'+
    '<section class="fh-main" aria-label="Compare versions">'+
    '<div class="fh-compare"><label><span>From <small id="fh-left-source"></small></span><select id="fh-from"></select></label>'+
    '<button class="fh-swap" title="Swap versions" aria-label="Swap versions">⇄</button>'+
    '<label><span>To <small id="fh-right-source"></small></span><select id="fh-to"></select></label></div>'+
    '<div class="fh-detail"></div>'+
    '<div class="fh-hidden" hidden><span role="status"></span><button>Show selected</button></div>'+
    '<div class="fh-diff rd-host"></div></section>'
  const host=find('.fh-diff'),list=find('.fh-list'),more=find('.fh-more'),detail=find('.fh-detail')
  const from=find('#fh-from'),to=find('#fh-to'),swap=find('.fh-swap')
  const query=find('input'),author=find('.fh-author'),count=find('.fh-total')
  const notice=find('.fh-hidden'),show=find('.fh-hidden button')
  const progress=find('.fh-loading'),elapsed=progress.querySelector('span')
  const boundary=find('.fh-boundary')
  const pages={pull:{items:[]},branch:{items:[],branch},full:{items:[]}}
  let scope=pull?'pull':'branch',reading,comparing,versions,view,selectedOnly=false
  const origin=name=>name==='pull'?'PR #'+pull.number:name==='full'?'Through '+short(through):pages.branch.branch
  const parent=document.createElement('button')
  parent.className='fh-parent'
  parent.textContent='Compare with parent'
  parent.onclick=()=>{
    from.value=''
    void compare()
    from.focus()
  }
  document.body.append(dialog)
  dialog.showModal()
  dialog.addEventListener('close',()=>{
    view?.closeFind?.()
    reading?.abort()
    comparing?.abort()
    dialog.remove()
  },{once:true})
  find('.fh-back').onclick=()=>dialog.close()
  dialog.onclick=e=>e.stopPropagation()
  dialog.onkeydown=e=>{
    e.stopPropagation()
    if(e.isComposing||e.defaultPrevented)return
    if((e.ctrlKey||e.metaKey)&&!e.shiftKey&&!e.altKey&&e.code==='KeyF'&&view?.find())e.preventDefault()
    if(e.key==='Escape'&&find('.rd-find:not([hidden])')){
      e.preventDefault()
      view?.closeFind()
    }
    if(e.key==='F7'&&view?.step){e.preventDefault();view.step(e.shiftKey?-1:1)}
  }

  function mark(){
    if(!to.value){notice.hidden=true;return}
    const hidden=new Map([[to.value,'To']])
    if(from.value)hidden.set(from.value,from.value===to.value?'From & To':'From')
    for(const row of list.children){
      const sha=row.dataset.version
      row.setAttribute('aria-pressed',String(sha===to.value))
      row.querySelector('.fh-tag').textContent=hidden.get(sha)||''
      if(!row.hidden)hidden.delete(sha)
    }
    notice.hidden=!selectedOnly&&!hidden.size
    const filterActive=query.value.trim()||author.value
    const region=filterActive?'this filter':scope==='pull'?'this PR':'this list'
    find('.fh-hidden span').textContent=selectedOnly?'Showing selected versions only':
      [...hidden.values()].reverse().join(' & ')+' outside '+region
    show.textContent=selectedOnly?'Back to list':'Show selected'
  }
  function filter(){
    const page=pages[scope]
    const text=query.value.trim().toLowerCase()
    let visible=0
    for(const row of list.children){
      const v=versions.get(row.dataset.version)
      row.hidden=!selectedOnly&&!!((author.value&&author.value!==v.author)||!((v.sha+' '+v.message).toLowerCase().includes(text)))
      if(!row.hidden)visible++
    }
    count.textContent=selectedOnly?'Selected versions':(visible===page.items.length?'':visible+' of ')+page.items.length+
      (page.more?'+':'')+(page.items.length===1&&!page.more?' version':' versions')+' · '+origin(scope)
    list.classList.toggle('fh-no-match',visible===0&&page.items.length>0)
    mark()
  }
  function renderList(){
    const items=pages[scope].items
    const current=author.value
    author.replaceChildren(new Option('All authors',''))
    for(const name of [...new Set(items.map(v=>v.author))].sort())author.add(new Option(name,name))
    if(items.some(v=>v.author===current))author.value=current
    // The two endpoints can belong to different branches. A temporary list
    // shows both without clearing either the filter or the chosen comparison.
    const rows=selectedOnly?[...new Set([to.value,from.value].filter(Boolean))].map(sha=>versions.get(sha)):items
    find('.fh-filter').hidden=selectedOnly
    list.innerHTML=rows.map(v=>'<button data-version="'+esc(v.sha)+'" title="'+
      esc(v.message+'\n'+v.path+'\n'+v.sha+'\nShift-click to set From')+'">'+
      '<span class="fh-title">'+esc(v.message||short(v.sha))+'</span>'+
      '<span class="fh-by"><span>'+esc(v.author)+'</span>'+esc(date(v.date))+'</span>'+
      '<span class="fh-meta"><code>'+short(v.sha)+'</code><span class="fh-origin">'+
      (selectedOnly?esc(origin(v.scope)):v.status==='modified'?'':esc(v.status))+'</span>'+
      '<span class="fh-tag"></span></span></button>').join('')
    more.hidden=selectedOnly||!pages[scope].more
    boundary.hidden=selectedOnly||!pages[scope].boundary
    if(!boundary.hidden)boundary.textContent='Local history is incomplete at '+short(pages[scope].boundary)+
      '. Fetch earlier commits and reopen History to see more.'
    more.disabled=false
    more.textContent='Load earlier versions'
    filter()
  }
  show.onclick=()=>{
    selectedOnly=!selectedOnly
    renderList()
    find('.fh-scroll').scrollTop=0
    if(notice.hidden)find('[data-version]:not([hidden])')?.focus()
  }
  list.addEventListener('mousedown',event=>{
    if(event.shiftKey&&event.button===0&&event.target.closest('[data-version]'))event.preventDefault()
  })
  query.oninput=author.onchange=filter
  function selectors(keep){
    // A commit may be present in both histories. Keep the same verified
    // backend key when rebuilding the choices around an explicit comparison.
    const pinned=keep?[versions.get(from.value),versions.get(to.value)].filter(Boolean):[]
    versions=new Map()
    from.replaceChildren(new Option('Parent commit',''))
    to.replaceChildren()
    for(const name of new Set([scope,'pull','branch','full'])){
      const page=pages[name]
      if(!page.items.length)continue
      const group=document.createElement('optgroup')
      group.label=origin(name)
      for(const v of page.items){
        if(versions.has(v.sha)||pinned.some(p=>p.sha===v.sha&&p!==v))continue
        versions.set(v.sha,v)
        group.append(new Option(short(v.sha)+' · '+v.author+' · '+v.message,v.sha))
      }
      if(group.children.length){
        from.append(group.cloneNode(true))
        to.append(group)
      }
    }
  }
  function syncSelection(){
    const left=versions.get(from.value),right=versions.get(to.value)
    from.options[0].textContent=right.parent?'Parent · '+short(right.parent):'Empty file · initial commit'
    swap.disabled=!left||left===right
    for(const [select,version,source] of [[from,left,'#fh-left-source'],[to,right,'#fh-right-source']]){
      const name=version?Object.keys(pages).filter(key=>pages[key].items.some(v=>v.sha===version.sha)).map(origin).join(' · '):'Automatic'
      find(source).textContent=name
      select.title=name+' · '+select.selectedOptions[0].text
    }
  }
  function message(text,retry){
    const box=document.createElement('div')
    box.className='fh-message'
    box.setAttribute('role','status')
    box.textContent=text
    if(retry){
      const button=document.createElement('button')
      button.textContent='Retry'
      button.onclick=retry
      box.append(button)
    }
    host.replaceChildren(box)
  }
  async function compare(){
    comparing?.abort()
    comparing=new AbortController()
    const {signal}=comparing
    const left=versions.get(from.value),right=versions.get(to.value)
    if(!right)return
    view?.closeFind?.()
    view=null
    if(selectedOnly)renderList()
    else mark()
    syncSelection()
    detail.innerHTML='<strong>'+esc(right.message)+'</strong><span>'+esc(right.author)+' · '+esc(date(right.date))+'</span>'
    if(left)detail.append(parent)
    // Code can open commits reachable from its current snapshot. The main
    // branch or later commits in a PR may lie outside that snapshot.
    const inSnapshot=right.scope==='full'||right.scope==='pull'&&(!preferred||right.sha===preferred)
    if(!pull||fromCode&&inSnapshot){
      const link=(label,action)=>{
        const button=document.createElement('button')
        button.textContent=label
        button.onclick=()=>{dialog.close();action(right)}
        detail.append(button)
      }
      link('Open commit',openCommit)
      if(status.stats.githubRepository)link('Find PR',openPull)
    }
    message('Comparing versions…')
    try{
      const data=await request('file-history/diff',{sha:status.sha,to:right.key,...(left?{from:left.key}:{})},null,signal)
      if(signal.aborted||!dialog.open)return
      const {file,before,after,comparison}=data
      const endpoint=(sha,v)=>sha?short(sha)+(v?' · '+date(v.date):' · Parent'):'Empty file'
      view=renderDiff(host,{file,viewMode,
        sides:{left:'From',right:'To',leftDetail:endpoint(before,left||versions.get(before)),rightDetail:endpoint(after,right)},
        githubLink:(line,old,end,endOld=old)=>old===endOld?githubFileLink(status.stats.githubRepository,
          old?before:after,old?file.previousPath||file.path:file.path,line,end):undefined,
        comparison:comparison&&{path:file.path,sha:after,signal,current:()=>dialog.open&&!signal.aborted,
          load:async()=>comparison,hasFile:()=>false,onTree:()=>{}}})
    }catch(error){if(!signal.aborted)message(error.message,compare)}
  }
  from.onchange=to.onchange=compare
  swap.onclick=()=>{
    const value=from.value
    from.value=to.value
    to.value=value
    void compare()
  }
  list.onclick=e=>{
    const row=e.target.closest('[data-version]')
    if(!row)return
    if(e.shiftKey)from.value=row.dataset.version
    else to.value=row.dataset.version
    void compare()
  }

  async function load(next,append=false){
    reading?.abort()
    reading=new AbortController()
    const task=reading,{signal}=task
    scope=next
    const page=pages[scope]
    count.removeAttribute('title')
    more.removeAttribute('title')
    let keep=append||!!from.value
    if(!append){
      selectedOnly=false
      find('.fh-filter').hidden=false
      notice.hidden=true
      query.disabled=author.disabled=true
      parent.disabled=true
      if(!keep){
        comparing?.abort()
        view?.closeFind?.()
        view=null
        detail.replaceChildren()
        from.replaceChildren()
        to.replaceChildren()
        find('#fh-left-source').textContent=find('#fh-right-source').textContent=''
        message('Reading file history…')
      }
      for(const tab of dialog.querySelectorAll('[data-scope]'))tab.setAttribute('aria-pressed',String(tab.dataset.scope===scope))
      list.replaceChildren()
      boundary.hidden=true
      query.value=''
      author.replaceChildren(new Option('All authors',''))
      from.disabled=to.disabled=swap.disabled=more.hidden=true
      count.textContent='Reading history…'
    }else{
      more.disabled=true
      more.textContent='Loading…'
    }
    function paint(){
      const a=from.value,b=to.value
      selectors(keep)
      query.disabled=author.disabled=parent.disabled=false
      from.disabled=to.disabled=!keep&&!page.items.length
      if(keep){
        from.value=a
        to.value=b
        syncSelection()
      }else if(page.items.length){
        to.value=(page.items.find(v=>scope==='pull'&&v.sha===preferred)||page.items[0]).sha
      }else to.value=''
      renderList()
      if(keep)return
      if(!page.items.length){
        if(page.boundary)return message('No verified changes in the available history.')
        if(scope==='pull'){
          message('This file was not changed in PR #'+pull.number+'.')
          const all=document.createElement('button')
          all.textContent='View history through '+short(through)
          all.onclick=()=>load('full')
          host.querySelector('.fh-message').append(all)
          return
        }
        return message('No changes to this file '+(scope==='full'?'through '+short(through):'in '+page.branch)+'.')
      }
      void compare()
      keep=true
    }
    const started=performance.now()
    let stopped
    const stop=text=>{stopped=text;task.abort()}
    progress.hidden=true
    progress.querySelector('button').onclick=()=>stop('History loading stopped.')
    const tick=setInterval(()=>{
      if(signal.aborted||!dialog.open)return
      const seconds=Math.floor((performance.now()-started)/1000)
      progress.hidden=false
      elapsed.textContent=(page.items.length?'Reading earlier versions':'Looking for changes')+' · '+seconds+'s'
      if(!keep&&seconds===2)message('Git is checking the file’s history, including renames. Versions appear as they are found.')
    },1000)
    const timeout=setTimeout(()=>stop('File history timed out. Check your connection to CodeAtlas and retry.'),70000)
    function accept(items){
      if(signal.aborted||!dialog.open)return
      page.items.push(...items.map(v=>({...v,scope})))
      page.tip=status.sha
      page.branch=branch
      page.more=false
      paint()
    }
    try{
      if(append||!page.tip){
        const params={sha:status.sha,path,offset:page.items.length}
        if(scope==='full'){
          params.full=true
          if(through!==pull.head)params.through=through
        }
        const result=scope==='pull'||scope==='full'
          ?await request('pull/history',{...params,...pull},{},signal)
          :pull?await request('file-history',{...params,branch:true,...(previousPath?{previousPath}:{})},null,signal)
          :await request('file-history',{...params,stream:true},null,signal,body=>readPage(body,status.sha,accept))
        signal.throwIfAborted()
        if(!dialog.open)return
        if(page.tip&&page.tip!==result.tip)throw Error('Branch updated. Reopen history to refresh.')
        page.items.push(...result.items.map(v=>({...v,scope})))
        page.tip=result.tip
        page.more=result.more
        page.boundary=result.boundary
        page.branch=pull?result.branch||branch:branch
        if(pull&&result.branch&&(scope==='branch'||!pages.branch.tip)){
          pages.branch.branch=result.branch
          const tab=find('[data-scope="branch"]')
          tab.textContent=tab.title=result.branch
        }
      }
      paint()
    }catch(error){
      if(task!==reading||!dialog.open||signal.aborted&&!stopped)return
      const reason=stopped||error.message
      if(!keep){count.textContent='History unavailable';message(reason,()=>load(scope))}
      else{
        if(!append&&!page.items.length){
          count.textContent='History unavailable'
          from.disabled=to.disabled=parent.disabled=false
          syncSelection()
        }
        page.more=!!page.tip
        more.textContent=page.tip?'Retry earlier versions':'Retry history'
        more.title=reason
        count.textContent=reason
        count.title=reason
        more.hidden=more.disabled=false
      }
    }finally{
      clearTimeout(timeout)
      clearInterval(tick)
      if(task===reading)progress.hidden=true
    }
  }
  for(const tab of dialog.querySelectorAll('[data-scope]'))tab.onclick=()=>load(tab.dataset.scope)
  more.onclick=()=>load(scope,!!pages[scope].tip)
  void load(scope)
}
