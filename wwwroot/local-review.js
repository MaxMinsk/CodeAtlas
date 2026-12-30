import {discussionDialog,quiet,threadLabel} from './local-discussions.js'
import {renderDiff} from './diff.js'
import {patchModel} from './diff-model.js'
import {changeGroups} from './smart-diff.js'
import {anchorAt,localDrafts,placeNote} from './local-anchors.js'
import {reviewFileLayout,reviewFileTree,renderFileTree,reviewFlowControls,reviewLayoutControls} from './review-files.js'
import {reviewStream} from './review-stream.js'
import {reviewWorkspace} from './review-workspace.js'
import {localGraph} from './local-graph.js'

const views={all:['HEAD','Working tree'],staged:['HEAD','Index'],unstaged:['Index','Working tree'],branch:['Merge base','Working tree'],reviewed:['Last review','Working tree']}
const statusLabel={added:'A',removed:'D',modified:'M',renamed:'R',untracked:'?',conflict:'!'}
const fileCount=n=>n+(n===1?' file':' files')
const snapshotSize=(n,save=false)=>n===1?'1 file':n?(save?'all ':'All ')+fileCount(n):save?'current HEAD':'Current HEAD'

export function localReview({nav,icon,esc,getStatus,onCheckout,onDiscussions}){
  const tab=document.querySelector('.workspaceNav [data-rv=local]')
  const tabs=tab.closest('.workspaceNav')
  const root=document.createElement('dialog')
  root.id='localReview'
  root.setAttribute('aria-label','Local changes')
  root.innerHTML='<div class="rv-top"><button data-exit title="Close local review (Esc)">'+icon('x')+'</button></div>'+
    '<div class="lc-controls"><strong><small>Working tree</small>'+icon('git-branch')+'<span></span></strong>'+
    '<select aria-label="Compare changes"><option value="all">All edits</option><option value="reviewed" disabled>Since last review</option><option value="staged">Staged</option><option value="unstaged">Unstaged</option><option value="branch">Branch changes</option></select>'+
    '<input aria-label="Base ref" placeholder="Base branch" hidden><button data-reload title="Refresh local changes">'+icon('refresh-cw')+'</button>'+
    '<span class="lc-meta clip"></span><button data-next-reply hidden></button>'+
    '<div class="lc-impact"><div class="lc-index" hidden><progress max="100" aria-label="Overall indexing progress"></progress>'+
    '<span class="lc-overall"></span><span class="lc-stage clip"></span><time></time></div>'+
    '<span class="lc-impact-status clip" role="status"></span>'+
    '<button hidden data-index-summary popovertarget="lc-index-details" title="Show indexing summary" aria-label="Indexed · Show indexing summary">'+
    icon('circle-check')+'<span>Indexed</span></button><section popover id="lc-index-details" aria-label="Indexing summary"></section>'+
    '<button data-impact disabled title="Changed symbols, affected tests and callers">'+icon('network')+
    '<span>Impact</span><small></small></button></div>'+
    '<button data-notes aria-pressed="false">Comments</button><button data-agent disabled>'+icon('copy')+'Copy for agent</button></div>'+
    '<div class="lc-notice" role="status" hidden></div>'+
    '<div class="rv-filesbar"><button data-rv="toggle-files" aria-expanded="true" aria-controls="lc-tree">'+icon('list-tree')+'<span class="rv-counter">Files</span></button>'+
    '<button data-step="-1" title="Previous file (K)">'+icon('arrow-up')+'</button><button data-step="1" title="Next file (J)">'+icon('arrow-down')+'</button>'+
    reviewFlowControls(icon)+'<button data-full aria-pressed="false">Full file</button>'+
    '<div class="spacer"></div><span class="rv-progress" role="status"></span><button data-rv="unread">Next unread</button>'+
    '<button data-rv="viewed" aria-pressed="false">Mark file viewed</button></div>'+
    '<div class="lc-main"><div class="rv-files rv-tree-mode" id="lc-tree">'+reviewLayoutControls(icon)+
    '<div class="lc-checkpoint"><button data-mark disabled aria-describedby="lc-coverage">Save review snapshot…</button><button data-forget hidden title="Delete saved snapshot" aria-label="Delete saved snapshot">'+icon('x')+'</button></div>'+
    '<small id="lc-coverage">All working tree edits</small>'+
    '<div class="lc-file-filters"><button data-rv="hide-viewed" aria-pressed="false">Hide viewed</button>'+
    '<button data-rv="updated" aria-pressed="false" title="Updated since viewed" hidden></button></div>'+
    '<input type="search" aria-label="Filter local files" placeholder="Filter files"><div class="lc-list"></div><div class="lc-private">Local only · No GitHub posts</div></div>'+
    '<div class="lc-diff rv-diff"></div></div>'
  document.body.append(root)
  const find=s=>root.querySelector(s)
  const mode=find('select'),base=find('[aria-label="Base ref"]'),filters=find('[type=search]'),diff=find('.lc-diff')
  const list=find('.lc-list'),agent=find('[data-agent]'),notesButton=find('[data-notes]'),fullButton=find('[data-full]')
  const collapsed=new Set(),layout=reviewFileLayout(),expanded=new Set()
  let state,path,showNotes=false,prior,request=0,controller,busy=false,activeView='all',target='',rendered,checkout
  let lastChecked=0,polling=false,enabled=false
  let backToSearch
  const badge=document.createElement('b'),total=document.createElement('b')
  let countedAt=0,countedVersion,changedFiles,replies=0
  total.className='lc-count'
  total.hidden=true
  badge.className='lc-badge'
  badge.hidden=true
  tab.append(total,badge)
  function describeTab(){
    const files=changedFiles==null?'':(' · '+changedFiles+' changed '+(changedFiles===1?'file':'files'))
    const notes=replies?' · '+replies+' unread agent '+(replies===1?'reply':'replies'):''
    tab.title='Local changes in the checked-out worktree'+files+notes
    tab.setAttribute('aria-label','Local changes'+files+notes)
  }
  function showTotal(count,version){
    countedVersion=version
    countedAt=Date.now()
    if(changedFiles===count)return
    changedFiles=count
    total.hidden=!count
    total.textContent=count>999?'999+':String(count)
    describeTab()
  }
  function unread(count){
    if(count!==replies){replies=count;describeTab()}
    badge.hidden=!count
    badge.textContent=String(count)
    badge.title=count+' unread agent replies'
    find('[data-next-reply]').hidden=!count
    find('[data-next-reply]').textContent='Next reply · '+count
  }
  let priorNotes,historyMode=false
  async function pulse(){
    if(!enabled||polling||!checkout||document.hidden||busy)return
    polling=true
    try{
      const branch=checkout.branch
      const info=await post('pulse',{branch})
      if(branch!==checkout.branch||busy)return
      unread(info.unread)
      if(priorNotes!==info.notesVersion){
        if(priorNotes!=null)onDiscussions?.()
        priorNotes=info.notesVersion
      }
      const interval=info.watching?90000:15000
      if(root.open&&state&&!diff.querySelector('.rd-composer')&&!root.querySelector('dialog[open]')){
        if(info.version!==state.version||info.notesVersion!==state.notesVersion||info.reviewedAt!==state.reviewedAt||
           Date.now()-lastChecked>interval)await refresh(true)
        if(activeView==='all')return
      }
      const elapsed=Date.now()-countedAt
      if(elapsed>interval||(info.version!==countedVersion&&elapsed>=3000)){
        const previous=checkout
        countedAt=Date.now()
        const result=await post('count')
        if(previous!==checkout||busy||!enabled)return
        showTotal(result.count,result.version)
        if(!root.open&&(checkout.head!==result.head||checkout.branch!==result.branch)){
          checkout=result
          onCheckout?.(result)
        }
      }
    }catch{/* A manual refresh remains available. */}
    finally{polling=false}
  }
  setInterval(pulse,3000)
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)void pulse()})
  let stream,order=[],continuous=true
  const workspace=reviewWorkspace((_,params,body)=>post(body.action,body),getStatus)
  const viewed=new Set(),updated=new Set()
  let versions=new Map(),hideViewed=false,onlyUpdated=false,reviewScope,saveTimer,point
  try{continuous=localStorage.getItem('atlas.localFlow')!=='single'}catch{}
  const isFull=name=>continuous===expanded.has(name)
  const graph=localGraph({root,esc,icon,post:(action,data,signal)=>post(action,data,signal,true),
    jump(hit){
      if(!state||showNotes||root.querySelector('dialog[open]')||!canLeave())return false
      const index=state.files.findIndex(f=>f.path===hit.file&&f.status!=='removed')
      if(index<0)return false
      filters.value=''
      hideViewed=onlyUpdated=false
      path=hit.file
      if(!isFull(path)){
        if(continuous)expanded.add(path)
        else expanded.delete(path)
      }
      renderList()
      const focus={agent:true,path,line:hit.line,side:'RIGHT'}
      if(stream)void stream.jump(index,focus,null,0,true)
      else void refresh(false,focus,true)
      return true
    }})
  function loadViewed(saved){
    // Existing browser marks are still usable on the same origin.
    try{
      versions=new Map(saved?.length?saved:JSON.parse(localStorage.getItem(reviewScope)||'[]'))
    }catch{versions=new Map(saved||[])}
  }
  function syncViewed(){
    viewed.clear()
    updated.clear()
    for(const f of state.files){
      if(versions.has(f.path))(versions.get(f.path)===f.version?viewed:updated).add(f.path)
    }
    if(!updated.size)onlyUpdated=false
  }
  function remember(index,scroll,folds){
    const name=state?.files[index]?.path
    if(!name||!scroll||!folds)return
    point={path:name,continuous:!!stream,top:Math.max(0,scroll.scrollTop),left:Math.max(0,scroll.scrollLeft),
      expanded:rendered.expanded,folded:folds.file,full:!!folds.full,hunks:folds.hunks.slice(0,256),...rendered.visibleLine()}
    workspace.save(reviewScope,point)
  }
  function savePosition(){
    clearTimeout(saveTimer)
    if(!rendered||!state||diff.querySelector('.rd-composer'))return
    if(stream)stream.save()
    else remember(state.files.findIndex(f=>f.path===rendered.path),diff.querySelector('.rd-scroll'),rendered.folds())
  }
  function scheduleSave(){
    clearTimeout(saveTimer)
    saveTimer=setTimeout(savePosition,350)
  }
  diff.addEventListener('scroll',e=>{
    if(e.target.matches('.rv-stream,.rd-scroll'))scheduleSave()
  },true)
  window.addEventListener('pagehide',savePosition)
  document.addEventListener('visibilitychange',()=>{if(document.hidden)savePosition()})
  function release(){
    clearTimeout(saveTimer)
    stream?.dispose()
    stream=null
    rendered=null
    diff.classList.remove('rd-host')
    delete diff.dataset.stamp
  }
  function notice(text=''){
    find('.lc-notice').textContent=text
    find('.lc-notice').hidden=!text
  }
  async function post(action,data={},signal,graphRequest=false){
    const workspaceRequest=action.startsWith('review-')
    const response=await fetch(graphRequest?'/api/local/graph':'/api/local',{method:'POST',signal,
      keepalive:workspaceRequest&&action!=='review-load',
      headers:{'Content-Type':'application/json','X-CodeAtlas-Session':getStatus().stats.serverId},
      body:JSON.stringify(workspaceRequest?data:{action,view:activeView,target:graphRequest&&activeView==='reviewed'?state.checkpointVersion:target,
        ...(['list','context','pulse','count','search'].includes(action)?{}:{head:state.head,branch:state.branch}),...data})})
    const result=await response.json().catch(()=>null)
    if(!response.ok)throw Object.assign(Error(result?.error||'Local review unavailable. Refresh to retry.'),{missing:result?.missing})
    return result
  }
  function canLeave(){
    if(!diff.dataset.dirty&&!diff.querySelector('.rd-composer'))return true
    const form=diff.querySelector('[data-dirty=true] .rd-composer')||diff.querySelector('.rd-composer')
    notice('Save your local comment, keep the draft or discard it first.')
    if(form){
      form.scrollIntoView({block:'center',inline:'nearest'})
      form.querySelector('textarea')?.focus({preventScroll:true})
    }
    return false
  }
  function close(){
    if(!canLeave())return false
    savePosition()
    request++
    controller?.abort()
    graph.reset()
    release()
    root.close()
    nav.show(prior.host,prior.view)
    if(new URLSearchParams(location.hash.slice(1)).has('local'))history.replaceState(null,'',location.pathname+location.search)
    diff.replaceChildren()
    state=null
    backToSearch=null
    return true
  }
  function open(hash,match=null,back=null){
    if(tab.hidden||root.open&&!canLeave())return
    backToSearch=back
    const exit=find('[data-exit]')
    exit.title=back?'Back to Code search (Esc)':'Close local review (Esc)'
    exit.setAttribute('aria-label',exit.title)
    exit.innerHTML=back?icon('arrow-left')+'<span>Back to search</span>':icon('x')
    let focus=null
    if(!root.open){
      filters.value=''
      showNotes=historyMode=hideViewed=onlyUpdated=false
    }
    if(hash){
      mode.value=Object.hasOwn(views,hash.get('local'))?hash.get('local'):'all'
      if(hash.has('base'))base.value=hash.get('base')
      path=hash.get('diff')
      filters.value=''
      showNotes=historyMode=false
      if(path)focus={path,agent:true,line:Number(hash.get('diffLine'))||null,side:'RIGHT',match}
    }
    if(root.open){void refresh(false,focus);return}
    prior={host:tabs.parentNode,view:tabs.querySelector('[aria-current=page]')?.dataset.rv||'close'}
    nav.show(find('.rv-top'),'local')
    root.showModal()
    void refresh(false,focus)
  }
  tabs.addEventListener('click',event=>{
    const button=event.target.closest('[data-rv]')
    if(!button)return
    if(button===tab){event.stopImmediatePropagation();open();return}
    if(root.open){
      event.stopImmediatePropagation()
      if(close()&&button.dataset.rv!==prior.view)queueMicrotask(()=>button.click())
    }
  },true)
  root.addEventListener('keydown',event=>{
    event.stopPropagation()
    if(!event.ctrlKey&&!event.metaKey&&!event.altKey&&!event.target.closest('input,textarea,select,dialog.lc-preview')){
      if(['j','k'].includes(event.key.toLowerCase())){event.preventDefault();step(event.key.toLowerCase()==='j'?1:-1);return}
      if(event.key.toLowerCase()==='v'){event.preventDefault();toggleViewed(path);return}
    }
    if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='f'&&!event.target.closest('textarea')){
      event.preventDefault();rendered?.find()
    }
  })
  function exitReview(){
    const back=backToSearch
    if(close())back?.()
  }
  root.addEventListener('cancel',e=>{e.preventDefault();exitReview()})
  find('[data-exit]').onclick=exitReview
  function openNotes(){return state.notes.filter(note=>!quiet(note)||!note.resolved&&note.replies?.some(r=>!r.read))}
  function visibleNotes(){return historyMode?state.notes.filter(quiet):openNotes()}
  function updateSelection(reveal=false){
    const index=state.files.findIndex(f=>f.path===path),pos=order.indexOf(index)
    const previous=list.querySelector('[aria-current=true]'),next=list.querySelector('[data-file="'+index+'"]')
    if(previous!==next){
      previous?.setAttribute('aria-current','false')
      next?.setAttribute('aria-current','true')
      if(reveal&&next){
        for(let group=next.closest('.rv-folder');group;group=group.parentElement.closest('.rv-folder')){
          group.hidden=false
          const parent=group.previousElementSibling
          parent.setAttribute('aria-expanded','true')
          collapsed.delete(Number(parent.dataset.rvdir))
        }
        next.scrollIntoView({block:'nearest'})
      }
    }
    find('.rv-counter').textContent=pos<0?'Files · '+order.length:'File '+(pos+1)+' of '+order.length
    for(const button of root.querySelectorAll('[data-step]'))button.disabled=order.length<2
    fullButton.disabled=!path||showNotes
    fullButton.setAttribute('aria-pressed',String(isFull(path)))
    fullButton.textContent=isFull(path)?'Changes only':'Full file'
    find('.rv-progress').textContent=viewed.size+' of '+state.files.length+' viewed'
    const viewedButton=find('[data-rv=viewed]')
    viewedButton.disabled=!path||showNotes||pos<0
    viewedButton.setAttribute('aria-pressed',String(viewed.has(path)))
    viewedButton.textContent=viewed.has(path)?'Viewed':'Mark file viewed'
    find('[data-rv=unread]').disabled=!order.some(i=>!viewed.has(state.files[i].path))
    find('[data-rv=hide-viewed]').setAttribute('aria-pressed',String(hideViewed))
  }
  function renderList(){
    const notes=openNotes()
    unread(notes.reduce((n,note)=>n+(note.replies||[]).filter(reply=>!reply.read).length,0))
    const reviewed=state.reviewedAt&&new Date(state.reviewedAt).toLocaleString()
    find('option[value="reviewed"]').disabled=!reviewed
    updateCheckpointControls()
    const coverage=find('#lc-coverage')
    coverage.textContent=activeView==='all'?snapshotSize(state.files.length)+' · local only':
      activeView==='reviewed'?'All working tree edits · local only':'Switch to All edits to save'
    find('[data-mark]').title='Includes all working tree edits and untracked files.'+(reviewed?' Last snapshot · '+reviewed:'')
    find('[data-forget]').hidden=!reviewed
    notesButton.textContent='Comments · '+notes.length
    notesButton.setAttribute('aria-pressed',String(showNotes))
    agent.disabled=!notes.some(n=>n.status==='pending')
    const query=filters.value.toLowerCase(),files=state.files,tree=layout.mode==='tree'
    const hierarchy=reviewFileTree(files)
    const changed=find('[data-rv=updated]')
    changed.hidden=!updated.size
    changed.textContent='Updated · '+updated.size
    changed.setAttribute('aria-pressed',String(onlyUpdated))
    order=(tree?hierarchy.order:files.map((_,i)=>i)).filter(i=>{
      const name=files[i].path
      return name.toLowerCase().includes(query)&&(!hideViewed||!viewed.has(name))&&(!onlyUpdated||updated.has(name))
    })
    const included=new Set(order)
    for(const button of root.querySelectorAll('[data-flow]'))button.setAttribute('aria-pressed',String((button.dataset.flow==='all')===continuous))
    for(const button of root.querySelectorAll('[data-layout]'))button.setAttribute('aria-pressed',String(button.dataset.layout===layout.mode))
    find('.rv-files').classList.toggle('rv-tree-mode',tree)
    const folders=find('[data-rv=folders]')
    folders.hidden=!tree||!hierarchy.tree.folders.length||!!query||onlyUpdated
    folders.title=collapsed.size?'Expand all folders':'Collapse all folders'
    folders.setAttribute('aria-label',folders.title)
    folders.innerHTML=icon(collapsed.size?'chevron-right':'chevron-down')
    const row=(index,depth=0)=>{
      if(!included.has(index))return ''
      const f=files[index],name=f.path.split('/').pop()
      const count=notes.filter(n=>n.path===f.path).length
      return '<div class="rv-file-row"><button class="lc-file" data-file="'+index+'" style="--depth:'+depth+'" aria-current="'+(f.path===path)+'" title="'+esc(f.path)+'">'+
        '<b class="'+f.status+'">'+statusLabel[f.status]+'</b><span class="clip">'+esc(name)+
        (tree?'':'<span class="lc-dir clip">'+esc(f.path.slice(0,-name.length))+'</span>')+'</span>'+
        (updated.has(f.path)?'<span class="rv-updated" title="Updated since viewed">Updated</span>':'')+
        (count?'<small>'+count+'</small>':'')+'</button>'+
        '<button class="rv-check" data-viewed="'+index+'" aria-label="Viewed '+esc(f.path)+'" aria-pressed="'+viewed.has(f.path)+'">'+icon('check','small')+'</button></div>'
    }
    const html=tree?renderFileTree(hierarchy.tree,row,query||onlyUpdated?new Set():collapsed,icon,esc):order.map(i=>row(i)).join('')
    list.innerHTML=html||'<p>'+(files.length?hideViewed&&viewed.size===files.length?'All files viewed':'No matching files':'No changes')+'</p>'
    const count=files.length
    find('.lc-meta').textContent=(activeView==='branch'?state.basis.slice(0,8)+' → ':activeView==='reviewed'?reviewed+' → ':'')+state.head.slice(0,8)+' · '+count+(count===1?' file':' files')
    find('.lc-controls strong span').textContent=state.branch
    find('.lc-controls strong').title='Working tree · '+state.branch+' · '+state.root
    updateSelection()
    stream?.sync(order)
  }
  function filePatch(entry,full,signal){
    return post('file',{path:entry.path,full,previousPath:entry.previousPath},signal)
  }
  async function checkNotes(container,signal){
    const groups=new Map()
    for(const note of visibleNotes()){
      if(note.view==='code')continue
      const key=JSON.stringify([note.path,note.view,note.view==='branch'?note.base:''])
      if(!groups.has(key))groups.set(key,[])
      groups.get(key).push(note)
    }
    for(const notes of groups.values()){
      if(!container.isConnected||signal.aborted)return
      const first=notes[0]
      const entry=state.files.find(f=>f.path===first.path)
      try{
        const file=await post('file',{path:first.path,view:first.view,target:first.base,full:true,previousPath:entry?.previousPath},signal)
          .catch(error=>{if(!error.missing)throw error})
        const model=file&&patchModel(file)
        for(const note of notes){
          const badge=container.querySelector('[data-note-id="'+CSS.escape(note.id)+'"] .rd-outdated')
          if(badge)badge.hidden=!!file&&!placeNote(note,file,model,note.view).outdated
        }
      }catch{/* An unreadable file does not prove that the line has changed. */}
    }
  }
  function renderNotes(){
    rendered=null
    diff.innerHTML='<div class="lc-notes"><h2>Local comments</h2>'+
      '<button data-history aria-pressed="'+historyMode+'">'+(historyMode?'Back to active':'History · '+state.notes.filter(quiet).length)+'</button>'+
      (visibleNotes().map((note,i)=>'<article data-note-id="'+esc(note.id)+'"><button data-go="'+i+'">'+esc(note.path)+' · '+note.line+(note.endLine>note.line?'–'+note.endLine:'')+' · '+note.view+'</button><small>'+note.head.slice(0,8)+'</small>'+
        ' <span class="rd-outdated" hidden>Outdated</span> <small>'+threadLabel(note)+'</small> '+
        (quiet(note)?'':'<button data-resolve="'+i+'">'+icon('check')+'Resolve</button>')+
        '<button data-respond="'+i+'">Reply to agent</button><p>'+esc(note.body)+'</p><code>'+esc(note.text)+'</code>'+
        (note.replies||[]).map(reply=>'<p class="lc-reply'+(reply.read?'':' is-new')+'" data-reply="'+esc(reply.id)+'"><strong>'+(reply.fromUser?'You':'Agent')+' · local</strong> '+
          (reply.read?'':'<button data-read="'+i+'">Mark read</button>')+esc(reply.body)+'</p>').join('')+'</article>').join('')||(historyMode?'<p>No earlier discussions on this branch.</p>':'<p>Use + beside a diff line to leave a private comment.</p>'))+'</div>'
    void checkNotes(diff.firstElementChild,controller.signal)
  }
  function localContext(file,host,slot,signal){
    const current=()=>!signal.aborted&&host.isConnected&&root.open
    return {local:true,path:file.path,signal,current,async load(){
      // Virtualized neighbours wait until visible. Context uses the same Git
      // view as the patch, independently of the local Roslyn index.
      if(slot)await slot.ready
      if(!current())return
      const source=await filePatch(file,true,signal)
      if(source.basis!==file.basis||source.previousPath!==file.previousPath||source.binary)
        throw Error('The local file changed. Refresh Changes.')
      const {rows}=patchModel(source)
      const after=[],removed=[]
      let oldLength=0
      for(const row of rows){
        if(row.left)oldLength++
        if((row.left&&row.left!==oldLength)||(row.right&&row.right!==after.length+1))
          throw Error('Incomplete local file. Refresh Changes.')
        if(row.right)after.push(row.text)
        if(row.kind==='remove')removed.push(row.text)
      }
      return {path:source.path,after,oldLength,removed,blocks:changeGroups(rows)}
    }}
  }
  function renderFile(file,focus,host=diff,slot,signal=controller.signal,saved){
    const model=patchModel(file)
    const place=n=>placeNote(n,file,model,activeView)
    const comments=openNotes().filter(n=>n.path===file.path&&n.view===activeView).flatMap(note=>{
      const parent=place(note)
      return [parent,...(note.replies||[]).map(reply=>({...reply,path:file.path,inReplyToId:note.id,author:reply.fromUser?'You · local':'Agent · local'}))]
    })
    const mark=focus?.agent?focus:focus&&place(focus)
    const full=isFull(file.path),draftStore=localDrafts(state.reviewId,activeView,file.path)
    const view=renderDiff(host,{
      viewport:slot?diff:null,folds:slot?.folds??(saved&&{file:saved.folded,hunks:saved.hunks,full:saved.full}),
      focusDraft:slot&&draftStore.load()?.target,
      comparison:!full&&['modified','renamed'].includes(file.status)&&model.hunks.length
        ?localContext(file,host,slot,signal):null,
      file,comments,canComment:!file.binary,reviewer:{local:true},sides:{left:views[activeView][0],right:views[activeView][1]},
      focusLine:mark&&!mark.outdated?mark.line:undefined,focusSide:mark?.side,
      navigation:!file.binary&&file.status!=='removed'&&/\.cs$/i.test(file.path)&&model.firstNewLine
        ?graph.navigation(file.path,host):null,
      draftStore,
      onDraftChange:message=>notice(message||''),
      async onReply({commentId,body}){
        const {notes,added}=await post('respond',{path:file.path,id:commentId,body})
        state.notes=notes
        renderList()
        return {...added.replies.at(-1),path:file.path,inReplyToId:commentId,author:'You · local'}
      },
      async onComment(comment){
        const {notes,added}=await post('add',{...comment,previousPath:file.previousPath,patch:file.stamp,full,...anchorAt(model,comment.side,comment.line,comment.endLine)})
        state.notes=notes
        renderList()
        return place(added)
      }
    })
    if(mark?.outdated)notice('Outdated comment · the line no longer matches uniquely. See Comments for the original text.')
    return {...view,stamp:file.stamp,path:file.path,expanded:expanded.has(file.path)}
  }
  async function startStream(focus,restore){
    const files=state.files,index=files.findIndex(f=>f.path===path)
    diff.replaceChildren()
    stream=reviewStream(diff,files,{
      label:'Local changes',compact:()=>{},remember,
      activate(i,view){
        if(i<0){rendered=path=null;updateSelection();return}
        path=files[i].path
        rendered=view
        updateSelection(true)
        if(view)scheduleSave()
      },
      async render(i,position,draft,host,signal,slot){
        try{
          const file=await filePatch(files[i],isFull(files[i].path),signal)
          if(!signal.aborted){
            const mark=i===index?focus:null
            if(mark)focus=null
            return renderFile(file,mark,host,slot,signal,position?.saved)
          }
        }catch(error){
          if(!signal.aborted)host.textContent=files[i].path+' · '+error.message
        }
      }
    })
    stream.sync(order)
    if(order.includes(index)){
      await stream.jump(index,focus?.agent?focus:restore?{saved:restore}:null,null,restore?.top)
      if(restore&&files===state?.files&&path===restore.path)rendered?.restoreLine(restore)
    }
  }
  async function streamChanged(signal){
    const mounted=[]
    stream.each((view,index)=>mounted.push([view,index]))
    for(const [view,index] of mounted){
      const entry=state.files[index]
      if((await filePatch(entry,isFull(entry.path),signal)).stamp!==view.stamp)return true
    }
    return false
  }
  async function refresh(background=false,focus=null,onlyFile=false){
    if(!background&&!canLeave()){mode.value=activeView;return}
    const id=++request
    controller?.abort()
    controller=new AbortController()
    const {signal}=controller
    busy=true
    updateCheckpointControls()
    if(!background)notice()
    const view=mode.value
    base.hidden=view!=='branch'
    if(!background&&!onlyFile){
      graph.reset()
      activeView=view
      target=base.value.trim()
      collapsed.clear()
    }
    try{
      const next=onlyFile?state:await post('list',{},signal)
      if(id!==request||diff.querySelector('.rd-composer'))return
      if(!onlyFile)lastChecked=Date.now()
      if(background&&state&&(next.branch!==state.branch||next.head!==state.head)){
        graph.reset()
        notice('Checkout changed to '+next.branch+' · '+next.head.slice(0,8)+'. Refresh to review this revision.')
        return
      }
      const unchanged=background&&state&&state.stamp===next.stamp&&state.reviewedAt===next.reviewedAt&&
        state.basis===next.basis&&JSON.stringify(state.notes)===JSON.stringify(next.notes)
      if(unchanged){state.version=next.version;state.notesVersion=next.notesVersion;state.checkpointVersion=next.checkpointVersion}
      if(unchanged&&stream&&!(await streamChanged(signal)))return
      if(id!==request||diff.querySelector('.rd-composer'))return
      if(!onlyFile||showNotes)savePosition()
      // reviewId includes both the project and checkout branch. Separate
      // explicit comparison bases, even when they have the same merge base.
      const scope='atlas.localViewed.'+next.reviewId+'.'+activeView+
        (activeView==='branch'?'.'+target:activeView==='reviewed'?'.'+next.checkpointVersion:'')
      const entering=!state||scope!==reviewScope
      if(entering){
        const saved=await workspace.load(scope,scope)
        if(id!==request||diff.querySelector('.rd-composer'))return
        point=saved.point??(reviewScope===scope?point:null)
        reviewScope=scope
        loadViewed(saved.viewed)
        expanded.clear()
        filters.value=''
        if(!state&&point&&!focus)try{if(!localStorage.getItem('atlas.localFlow'))continuous=point.continuous}catch{}
      }
      if(focus||entering)hideViewed=onlyUpdated=false
      if(focus)path=focus.path
      else if(entering)path=point?.path
      const nextPath=next.files.find(f=>f.path===path)?.path||next.files[0]?.path
      const restore=!focus&&!onlyFile&&point?.path===nextPath&&point?.continuous===continuous?point:null
      if(restore?.expanded)expanded.add(restore.path)
      if(unchanged&&stream)graph.reset()
      if(!unchanged||stream)release()
      checkout=next
      if(!onlyFile&&activeView==='all')showTotal(next.files.length,next.version)
      onCheckout?.(next)
      state=next
      graph.sync(next,activeView,activeView==='reviewed'?next.checkpointVersion:target)
      if(!onlyFile)syncViewed()
      const hit=focus?.match
      const stale=hit&&(hit.head!==next.head||hit.branch!==next.branch||hit.version!==next.files.find(f=>f.path===path)?.version)
      if(stale||focus?.agent&&path!==nextPath){
        notice(stale?'Local changes have moved since your search. Go back and search again.':'The requested file is not in the current diff.')
        path=null
        renderList()
        diff.textContent='Choose a changed file from the list.'
        return
      }
      // Search and explicit line links can land outside the patch context.
      if(focus?.agent&&focus.line&&!isFull(path)){
        if(continuous)expanded.add(path)
        else expanded.delete(path)
      }
      if(focus&&path!==nextPath){
        showNotes=true
        notice('The file is no longer in this comparison. The original comment is still available.')
      }
      path=nextPath
      if(!unchanged||continuous)renderList()
      if(entering||focus)list.querySelector('[aria-current=true]')?.scrollIntoView({block:'nearest'})
      if(showNotes){
        if(!unchanged)renderNotes()
        else if(diff.firstElementChild)void checkNotes(diff.firstElementChild,signal)
        return
      }
      if(!path){
        if(!unchanged)diff.innerHTML=activeView==='reviewed'?'<div class="lc-empty"><strong>No changes since your last review</strong><p>New edits will appear here automatically.</p></div>':'<div class="lc-empty"><strong>No changes in this view</strong><p>Already committed? Compare this branch with its base.</p><button data-branch>Branch changes</button></div>'
        return
      }
      if(continuous){await startStream(focus,restore);return}
      if(!order.some(i=>state.files[i].path===path)){
        if(!order.length){emptyFilter();return}
        path=state.files[order[0]].path
        updateSelection(true)
      }
      if(!background){diff.textContent='Reading changes…';rendered=null}
      const file=await filePatch(state.files.find(f=>f.path===path),isFull(path),signal)
      if(id!==request||diff.querySelector('.rd-composer'))return
      if(unchanged&&file.stamp===diff.dataset.stamp)return
      if(unchanged){
        graph.reset()
        graph.sync(next,activeView,activeView==='reviewed'?next.checkpointVersion:target)
      }
      const saved=restore?.path===path?restore:null
      rendered=renderFile(file,focus,diff,null,signal,saved)
      diff.dataset.stamp=file.stamp
      if(saved&&!diff.querySelector('.rd-composer')){
        await rendered.restoring
        if(id!==request)return
        const el=diff.querySelector('.rd-scroll')
        el.scrollTop=saved.top
        el.scrollLeft=saved.left
        rendered.restoreLine(saved)
      }
      scheduleSave()
    }catch(e){
      if(id!==request||signal.aborted)return
      notice(e.message)
      if(!background){
        release()
        diff.textContent='Refresh to retry.'
        if(!onlyFile){state=null;list.replaceChildren();agent.disabled=true;graph.reset()}
      }
    }finally{
      if(id===request){busy=false;updateCheckpointControls()}
    }
  }
  function selectView(view){
    if(!canLeave())return
    showNotes=false
    mode.value=view
    void refresh()
  }
  mode.onchange=()=>{if(!canLeave()){mode.value=activeView;return}selectView(mode.value)}
  base.onkeydown=event=>{if(event.key==='Enter')void refresh()}
  find('[data-reload]').onclick=()=>refresh()
  function updateCheckpointControls(){
    find('[data-mark]').disabled=busy||!state||!['all','reviewed'].includes(activeView)
    find('[data-forget]').disabled=busy||!state
  }
  async function checkpoint(action){
    if(!state||busy||!canLeave())return
    const save=action==='mark'
    const comparison=state
    let working=comparison
    if(save&&activeView==='reviewed'){
      // This comparison may omit earlier edits or include already committed files.
      const id=request
      find('[data-mark]').disabled=true
      try{
        working=await post('list',{view:'all',head:comparison.head,branch:comparison.branch},controller.signal)
      }catch(error){if(id===request)notice(error.message);return}
      finally{if(id===request)updateCheckpointControls()}
      if(id!==request||comparison!==state||busy||!root.open||!canLeave())return
    }
    const total=working.files.length
    const untracked=working.files.filter(f=>f.status==='untracked').length
    const confirm=document.createElement('dialog')
    confirm.className='lc-preview'
    const title=save?(state.reviewedAt?'Replace your review snapshot?':'Save review snapshot?'):'Delete saved snapshot?'
    confirm.setAttribute('aria-label',title)
    confirm.innerHTML='<h2>'+title+'</h2>'+(save?
      '<p><strong>'+snapshotSize(total)+'</strong> on '+esc(state.branch)+' · '+untracked+' untracked</p>'+
      '<p>'+fileCount(state.files.length-viewed.size)+' not viewed in this comparison. Filters and viewed marks do not limit what is saved.</p>'+
      '<p>Stored locally for <b>Since last review</b>. '+(state.reviewedAt?'This replaces your previous snapshot. ':'')+'Git stays unchanged.</p>':
      '<p>Only the saved comparison will be deleted. Comments and working files will be kept.</p>')+
      '<div><button data-cancel>Cancel</button><button data-confirm>'+(save?'Save '+snapshotSize(total,true):'Delete snapshot')+'</button></div>'
    root.append(confirm)
    confirm.onclick=e=>{
      if(e.target.closest('[data-cancel]'))confirm.close()
      if(e.target.closest('[data-confirm]'))confirm.close('yes')
    }
    confirm.addEventListener('cancel',e=>e.stopPropagation())
    confirm.showModal()
    await new Promise(resolve=>confirm.addEventListener('close',resolve,{once:true}))
    confirm.remove()
    if(confirm.returnValue!=='yes'||state!==comparison||!root.open)return
    busy=true
    updateCheckpointControls()
    try{
      await post(action,{preview:state.stamp,worktreeStamp:save?working.stamp:undefined})
      showNotes=false
      mode.value=save?'reviewed':'all'
      await refresh()
    }catch(error){notice(error.message)}
    finally{busy=false;updateCheckpointControls()}
  }
  find('[data-mark]').onclick=()=>checkpoint('mark')
  find('[data-forget]').onclick=()=>checkpoint('forget')
  let lastReply=''
  find('[data-next-reply]').onclick=async()=>{
    if(!state||!canLeave())return
    if(historyMode){historyMode=false;if(showNotes)renderNotes()}
    if(!showNotes){showNotes=true;await refresh(false,null,true)}
    const items=[...diff.querySelectorAll('.lc-reply.is-new')]
    const next=items[(items.findIndex(el=>el.dataset.reply===lastReply)+1)%items.length]
    if(!next)return
    lastReply=next.dataset.reply
    next.scrollIntoView({block:'center'})
    next.querySelector('button')?.focus({preventScroll:true})
  }
  function emptyFilter(){
    savePosition()
    controller?.abort()
    release()
    path=null
    updateSelection()
    diff.textContent='No files match the current filters.'
  }
  function applyFilters(){
    renderList()
    if(stream||showNotes||order.some(i=>state.files[i].path===path))return
    if(order.length)selectFile(order[0])
    else if(state.files.length)emptyFilter()
  }
  filters.oninput=()=>{if(state&&canLeave())applyFilters()}
  function selectFile(i){
    if(!state||!canLeave()||!state.files[i])return
    path=state.files[i].path
    showNotes=false
    if(stream)void stream.jump(i)
    else void refresh(false,null,true)
  }
  function step(delta){
    if(!state||!order.length)return
    const pos=order.findIndex(i=>state.files[i].path===path)
    selectFile(order[(pos+delta+order.length)%order.length])
  }
  function toggleViewed(name){
    const entry=state?.files.find(f=>f.path===name)
    if(!entry||showNotes||!canLeave())return
    if(viewed.has(name))versions.delete(name)
    else versions.set(name,entry.version)
    const scope=reviewScope
    try{
      if(versions.size)localStorage.setItem(scope,JSON.stringify([...versions]))
      else localStorage.removeItem(scope)
    }catch{/* Desktop storage remains available. */}
    void workspace.viewed(scope,name,versions.get(name)??null).then(ok=>{
      if(!ok&&reviewScope===scope&&root.open)notice('Could not save viewed marks for the next Desktop session.')
    })
    syncViewed()
    applyFilters()
  }
  find('[data-rv=hide-viewed]').onclick=()=>{
    if(!state||!canLeave())return
    hideViewed=!hideViewed
    applyFilters()
  }
  find('[data-rv=updated]').onclick=()=>{
    if(!state||!canLeave())return
    onlyUpdated=!onlyUpdated
    applyFilters()
  }
  find('.rv-filesbar').onclick=e=>{
    const b=e.target.closest('button')
    if(!b||!state)return
    if(b.dataset.step)return step(Number(b.dataset.step))
    if(b.dataset.rv==='viewed')return toggleViewed(path)
    if(b.dataset.rv==='unread'){
      const start=order.findIndex(i=>state.files[i].path===path)+1
      return selectFile([...order.slice(start),...order.slice(0,start)].find(i=>!viewed.has(state.files[i].path)))
    }
    if(b.dataset.rv==='toggle-files'){
      const panel=find('.rv-files')
      panel.hidden=!panel.hidden
      b.setAttribute('aria-expanded',String(!panel.hidden))
    }
    if(b.dataset.flow&&canLeave()){
      const all=b.dataset.flow==='all'
      if(continuous===all&&!showNotes)return
      continuous=all
      expanded.clear()
      try{localStorage.setItem('atlas.localFlow',b.dataset.flow)}catch{}
      showNotes=false
      void refresh(false,null,true)
    }
  }
  find('.rv-layout-tools').onclick=e=>{
    const b=e.target.closest('button')
    if(!b||!state||!canLeave())return
    if(b.dataset.layout)layout.set(b.dataset.layout)
    else if(collapsed.size)collapsed.clear()
    else for(const item of list.querySelectorAll('[data-rvdir]'))collapsed.add(Number(item.dataset.rvdir))
    renderList()
  }
  list.onclick=e=>{
    if(!state||!canLeave())return
    const check=e.target.closest('[data-viewed]')
    if(check)return toggleViewed(state.files[Number(check.dataset.viewed)].path)
    const folder=e.target.closest('[data-rvdir]'),file=e.target.closest('[data-file]')
    if(folder){
      const id=Number(folder.dataset.rvdir)
      if(collapsed.has(id))collapsed.delete(id)
      else collapsed.add(id)
      renderList()
    }
    if(file)selectFile(Number(file.dataset.file))
  }
  fullButton.onclick=()=>{
    if(!state||!path||!canLeave())return
    if(expanded.has(path))expanded.delete(path)
    else expanded.add(path)
    if(stream)void stream.jump(state.files.findIndex(f=>f.path===path),null,null,0,true)
    else void refresh(false,null,true)
  }
  notesButton.onclick=()=>{if(state&&canLeave()){showNotes=!showNotes;void refresh(false,null,true)}}
  diff.addEventListener('click',async e=>{
    if(e.target.closest('[data-history]')&&state){
      historyMode=!historyMode
      renderNotes()
      return
    }
    const read=e.target.closest('[data-read]')
    if(read&&state){
      const note=visibleNotes()[Number(read.dataset.read)]
      const el=read.closest('[data-reply]')
      try{
        const result=await post('read',{id:note.id,preview:el.dataset.reply})
        if(!el.isConnected||!state)return
        state.notes=result.notes
        el.classList.remove('is-new')
        read.remove()
        renderList()
      }catch(error){notice(error.message)}
      return
    }
    if(e.target.closest('[data-branch]'))selectView('branch')
    const button=e.target.closest('[data-resolve],[data-go],[data-respond]')
    if(!button||!state)return
    const note=visibleNotes()[Number(button.dataset.resolve??button.dataset.go??button.dataset.respond)]
    if(button.hasAttribute('data-respond')||button.hasAttribute('data-go')&&note.view==='code'){
      const {branch,head}=state
      discussionDialog({host:root,notes:[note],path:note.path,line:note.line,end:note.endLine,branch,esc,async save(body){
        const result=await post('respond',{id:note.id,path:note.path,body,branch,head})
        state.notes=result.notes
        historyMode=false
        renderList()
        renderNotes()
        notice('Reply saved locally. Ask your agent in chat to check comments.')
      }})
      return
    }
    if(button.hasAttribute('data-go')){
      filters.value=''
      path=note.path
      mode.value=note.view
      if(note.view==='branch')base.value=note.base
      showNotes=false
      return refresh(false,note)
    }
    try{
      const result=await post('resolve',{id:note.id})
      state.notes=result.notes
      renderList()
      renderNotes()
    }catch(error){notice(error.message)}
  })
  agent.onclick=async()=>{
    if(!state||!canLeave())return
    try{
      const preview=await post('preview')
      if(!root.open)return
      const dialog=document.createElement('dialog')
      dialog.className='lc-preview'
      dialog.innerHTML='<h2>Share local review</h2><p>Check the preview before sharing. It may include up to two earlier discussions from the same files across branches.</p>'+
        '<textarea aria-label="Review preview" readonly></textarea><p role="status"></p><div><button data-cancel>Close</button>'+
        '<button data-text>Copy as text</button><button data-path>Copy for agent</button></div>'
      const area=dialog.querySelector('textarea')
      area.value=preview.text
      root.append(dialog)
      dialog.onclose=()=>dialog.remove()
      dialog.showModal()
      dialog.onclick=async e=>{
        const b=e.target.closest('button')
        if(!b)return
        if(b.hasAttribute('data-cancel')){dialog.close();return}
        let value=preview.text
        try{
          if(b.hasAttribute('data-path')){
            const {path}=await post('export',{preview:preview.version})
            value='Read the local CodeAtlas review at "'+path+'". Verify the checkout and excerpts first. Address the open comments and report by ID.'
          }
          await navigator.clipboard.writeText(value)
          dialog.close()
          notice(b.hasAttribute('data-path')?'Copied review path and instructions. Paste them into your agent chat.':'Copied open comments as text.')
        }catch(error){
          area.value=value
          area.select()
          dialog.querySelector('[role=status]').textContent=error.message+' Copy the selected text manually.'
        }
      }
    }catch(error){notice(error.message)}
  }
  return {
    active:()=>root.open,open,close,
    canSearch:()=>enabled&&!!checkout,
    search:(text,signal)=>post('search',{view:'all',text},signal),
    openMatch:(hit,back)=>open(new URLSearchParams({local:'all',diff:hit.file,diffLine:String(hit.line)}),hit,back),
    label:(branch,sha)=>branch==='HEAD'&&checkout?.head===sha?checkout.branch:branch,
    enable(allowed,start){
      enabled=allowed
      tab.hidden=!allowed
      if(!allowed)return
      if(start)open(new URLSearchParams(location.hash.slice(1)))
      post('context').then(info=>{
        checkout=info
        void pulse()
        onCheckout?.(info)
        if(getStatus().sha===info.head&&tabs.querySelector('#branch')?.textContent==='HEAD'){
          const label=tabs.querySelector('#branch')
          label.textContent=info.branch
          label.parentElement.title='Code · '+info.branch+' · Follow checkout'
        }
        const ref=getStatus().stats.branch
        if(!base.value)base.value=ref&&ref!=='HEAD'&&ref!==info.branch?ref:info.suggested
      }).catch(()=>{})
    }
  }
}
