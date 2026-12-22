import {discussionDialog,quiet,threadLabel} from './local-discussions.js'
import {renderDiff} from './diff.js'
import {patchModel} from './diff-model.js'
import {changeGroups} from './smart-diff.js'
import {anchorAt,localDrafts,placeNote} from './local-anchors.js'
import {reviewFileLayout,reviewFileTree,renderFileTree,reviewFlowControls,reviewLayoutControls} from './review-files.js'
import {reviewStream} from './review-stream.js'
import {localGraph} from './local-graph.js'

const views={all:['HEAD','Working tree'],staged:['HEAD','Index'],unstaged:['Index','Working tree'],branch:['Merge base','Working tree'],reviewed:['Last review','Working tree']}
const statusLabel={added:'A',removed:'D',modified:'M',renamed:'R',untracked:'?',conflict:'!'}

export function localReview({nav,icon,esc,getStatus,onCheckout,onDiscussions}){
  const tab=document.querySelector('.workspaceNav [data-rv=local]')
  const tabs=tab.closest('.workspaceNav')
  const root=document.createElement('dialog')
  root.id='localReview'
  root.setAttribute('aria-label','Local changes')
  root.innerHTML='<div class="rv-top"><button data-exit title="Close local review (Esc)">'+icon('x')+'</button></div>'+
    '<div class="lc-controls"><strong>'+icon('git-branch')+'<span></span></strong>'+
    '<select aria-label="Compare changes"><option value="all">All edits</option><option value="reviewed" disabled>Since last review</option><option value="staged">Staged</option><option value="unstaged">Unstaged</option><option value="branch">Branch changes</option></select>'+
    '<input aria-label="Base ref" placeholder="Base branch" hidden><button data-reload title="Refresh local changes">'+icon('refresh-cw')+'</button>'+
    '<span class="lc-meta clip"></span><button data-next-reply hidden></button>'+
    '<button data-impact disabled title="Changed symbols, affected tests and callers">'+icon('network')+'Impact</button>'+
    '<button data-notes aria-pressed="false">Comments</button><button data-agent disabled>'+icon('copy')+'Copy for agent</button></div>'+
    '<div class="lc-index" hidden><progress max="100" aria-label="Local indexing progress"></progress><span role="status"></span><time></time></div>'+
    '<div class="lc-notice" role="status" hidden></div>'+
    '<div class="rv-filesbar"><button data-rv="toggle-files" aria-expanded="true" aria-controls="lc-tree">'+icon('list-tree')+'<span class="rv-counter">Files</span></button>'+
    '<button data-step="-1" title="Previous file (K)">'+icon('arrow-up')+'</button><button data-step="1" title="Next file (J)">'+icon('arrow-down')+'</button>'+
    reviewFlowControls(icon)+'<button data-full aria-pressed="false">Full file</button>'+
    '<div class="spacer"></div><span class="rv-progress"></span><button data-rv="unread">Next unread</button>'+
    '<button data-rv="viewed" aria-pressed="false">Mark viewed</button></div>'+
    '<div class="lc-main"><div class="rv-files rv-tree-mode" id="lc-tree">'+reviewLayoutControls(icon)+
    '<div class="lc-checkpoint"><button data-mark disabled title="Save a private snapshot of all working tree edits on this branch">Mark reviewed</button><button data-forget hidden title="Delete saved review" aria-label="Delete saved review">'+icon('x')+'</button></div>'+
    '<button data-rv="hide-viewed" aria-pressed="false">Hide viewed</button>'+
    '<input type="search" aria-label="Filter local files" placeholder="Filter files"><div class="lc-list"></div><div class="lc-private">Local only · No GitHub posts</div></div>'+
    '<div class="lc-diff rv-diff"></div></div>'
  document.body.append(root)
  const find=s=>root.querySelector(s)
  const mode=find('select'),base=find('[aria-label="Base ref"]'),filters=find('[type=search]'),diff=find('.lc-diff')
  const list=find('.lc-list'),agent=find('[data-agent]'),notesButton=find('[data-notes]'),fullButton=find('[data-full]')
  const collapsed=new Set(),layout=reviewFileLayout(),expanded=new Set()
  let state,path,showNotes=false,prior,request=0,controller,busy=false,activeView='all',target='',rendered,checkout
  let lastChecked=0,polling=false,enabled=false
  const badge=document.createElement('b')
  badge.className='lc-badge'
  badge.hidden=true
  tab.append(badge)
  function unread(count){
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
      if(!root.open||!state||diff.querySelector('.rd-composer')||root.querySelector('dialog[open]'))return
      if(info.version!==state.version||info.notesVersion!==state.notesVersion||info.reviewedAt!==state.reviewedAt||
         Date.now()-lastChecked>(info.watching?90000:15000))await refresh(true)
    }catch{/* A manual refresh remains available. */}
    finally{polling=false}
  }
  setInterval(pulse,3000)
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)void pulse()})
  let stream,order=[],continuous=true
  const viewed=new Map()
  let hideViewed=false,reviewScope
  try{continuous=localStorage.getItem('atlas.localFlow')!=='single'}catch{}
  const isFull=name=>continuous===expanded.has(name)
  const graph=localGraph({root,esc,icon,post:(action,data,signal)=>post(action,data,signal,true),
    jump(hit){
      if(!state||showNotes||root.querySelector('dialog[open]')||!canLeave())return false
      const index=state.files.findIndex(f=>f.path===hit.file&&f.status!=='removed')
      if(index<0)return false
      filters.value=''
      hideViewed=false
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
  function saveViewed(){
    try{
      if(viewed.size)localStorage.setItem(reviewScope,JSON.stringify([...viewed]))
      else localStorage.removeItem(reviewScope)
    }catch{/* A private browser may only allow in-memory review. */}
  }
  function release(){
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
    const response=await fetch(graphRequest?'/api/local/graph':'/api/local',{method:'POST',signal,
      headers:{'Content-Type':'application/json','X-CodeAtlas-Session':getStatus().stats.serverId},
      body:JSON.stringify({action,view:activeView,target:graphRequest&&activeView==='reviewed'?state.checkpointVersion:target,
        ...(action==='list'||action==='context'||action==='pulse'?{}:{head:state.head,branch:state.branch}),...data})})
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
    request++
    controller?.abort()
    graph.reset()
    release()
    root.close()
    nav.show(prior.host,prior.view)
    if(new URLSearchParams(location.hash.slice(1)).has('local'))history.replaceState(null,'',location.pathname+location.search)
    diff.replaceChildren()
    state=null
    return true
  }
  function open(hash){
    if(tab.hidden||root.open&&!canLeave())return
    let focus=null
    if(hash){
      mode.value=Object.hasOwn(views,hash.get('local'))?hash.get('local'):'all'
      if(hash.has('base'))base.value=hash.get('base')
      path=hash.get('diff')
      filters.value=''
      showNotes=historyMode=false
      if(path)focus={path,agent:true,line:Number(hash.get('diffLine'))||null,side:'RIGHT'}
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
  root.addEventListener('cancel',e=>{e.preventDefault();close()})
  find('[data-exit]').onclick=close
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
    viewedButton.textContent=viewed.has(path)?'Viewed':'Mark viewed'
    find('[data-rv=unread]').disabled=!order.some(i=>!viewed.has(state.files[i].path))
    find('[data-rv=hide-viewed]').setAttribute('aria-pressed',String(hideViewed))
  }
  function renderList(){
    const notes=openNotes()
    unread(notes.reduce((n,note)=>n+(note.replies||[]).filter(reply=>!reply.read).length,0))
    const reviewed=state.reviewedAt&&new Date(state.reviewedAt).toLocaleString()
    find('option[value="reviewed"]').disabled=!reviewed
    updateCheckpointControls()
    find('[data-mark]').title=reviewed?'Last review · '+reviewed:'Save a local snapshot of all edits, including untracked files'
    find('[data-forget]').hidden=!reviewed
    notesButton.textContent='Comments · '+notes.length
    notesButton.setAttribute('aria-pressed',String(showNotes))
    agent.disabled=!notes.some(n=>n.status==='pending')
    const query=filters.value.toLowerCase(),files=state.files,tree=layout.mode==='tree'
    const hierarchy=reviewFileTree(files)
    order=(tree?hierarchy.order:files.map((_,i)=>i)).filter(i=>files[i].path.toLowerCase().includes(query)&&(!hideViewed||!viewed.has(files[i].path)))
    const included=new Set(order)
    for(const button of root.querySelectorAll('[data-flow]'))button.setAttribute('aria-pressed',String((button.dataset.flow==='all')===continuous))
    for(const button of root.querySelectorAll('[data-layout]'))button.setAttribute('aria-pressed',String(button.dataset.layout===layout.mode))
    find('.rv-files').classList.toggle('rv-tree-mode',tree)
    const folders=find('[data-rv=folders]')
    folders.hidden=!tree||!hierarchy.tree.folders.length||!!query
    folders.title=collapsed.size?'Expand all folders':'Collapse all folders'
    folders.setAttribute('aria-label',folders.title)
    folders.innerHTML=icon(collapsed.size?'chevron-right':'chevron-down')
    const row=(index,depth=0)=>{
      if(!included.has(index))return ''
      const f=files[index],name=f.path.split('/').pop()
      const count=notes.filter(n=>n.path===f.path).length
      return '<div class="rv-file-row"><button class="lc-file" data-file="'+index+'" style="--depth:'+depth+'" aria-current="'+(f.path===path)+'" title="'+esc(f.path)+'">'+
        '<b class="'+f.status+'">'+statusLabel[f.status]+'</b><span class="clip">'+esc(name)+
        (tree?'':'<span class="lc-dir clip">'+esc(f.path.slice(0,-name.length))+'</span>')+'</span>'+(count?'<small>'+count+'</small>':'')+'</button>'+
        '<button class="rv-check" data-viewed="'+index+'" aria-label="Viewed '+esc(f.path)+'" aria-pressed="'+viewed.has(f.path)+'">'+icon('check','small')+'</button></div>'
    }
    const html=tree?renderFileTree(hierarchy.tree,row,query?new Set():collapsed,icon,esc):order.map(i=>row(i)).join('')
    list.innerHTML=html||'<p>'+(files.length?hideViewed&&viewed.size===files.length?'All files viewed':'No matching files':'No changes')+'</p>'
    const count=files.length
    find('.lc-meta').textContent=(activeView==='branch'?state.basis.slice(0,8)+' → ':activeView==='reviewed'?reviewed+' → ':'')+state.head.slice(0,8)+' · '+count+(count===1?' file':' files')
    find('.lc-controls strong span').textContent=state.branch
    find('.lc-controls strong').title=state.root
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
  function renderFile(file,focus,host=diff,slot,signal=controller.signal){
    const model=patchModel(file)
    const place=n=>placeNote(n,file,model,activeView)
    const comments=openNotes().filter(n=>n.path===file.path&&n.view===activeView).flatMap(note=>{
      const parent=place(note)
      return [parent,...(note.replies||[]).map(reply=>({...reply,path:file.path,inReplyToId:note.id,author:reply.fromUser?'You · local':'Agent · local'}))]
    })
    const mark=focus?.agent?focus:focus&&place(focus)
    const full=isFull(file.path),draftStore=localDrafts(state.reviewId,activeView,file.path)
    const view=renderDiff(host,{
      viewport:slot?diff:null,folds:slot?.folds,focusDraft:slot&&draftStore.load()?.target,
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
    return {...view,stamp:file.stamp}
  }
  async function startStream(focus,restore){
    const files=state.files,index=files.findIndex(f=>f.path===path)
    diff.replaceChildren()
    stream=reviewStream(diff,files,{
      label:'Local changes',compact:()=>{},remember:()=>{},
      activate(i,view){
        if(i<0){rendered=null;return}
        path=files[i].path
        rendered=view
        updateSelection(true)
      },
      async render(i,position,draft,host,signal,slot){
        try{
          const file=await filePatch(files[i],isFull(files[i].path),signal)
          if(!signal.aborted){
            const mark=i===index?focus:null
            if(mark)focus=null
            return renderFile(file,mark,host,slot,signal)
          }
        }catch(error){
          if(!signal.aborted)host.textContent=files[i].path+' · '+error.message
        }
      }
    })
    stream.sync(order)
    if(order.includes(index))await stream.jump(index,focus?.agent?focus:null,null,restore)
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
      activeView=view
      target=base.value.trim()
      collapsed.clear()
    }
    const scroll=diff.querySelector('.rd-scroll')?.scrollTop
    try{
      const next=onlyFile?state:await post('list',{},signal)
      if(id!==request||diff.querySelector('.rd-composer'))return
      if(!onlyFile)lastChecked=Date.now()
      if(background&&state&&(next.branch!==state.branch||next.head!==state.head)){
        graph.reset()
        notice('Checkout changed to '+next.branch+' · '+next.head.slice(0,8)+'. Refresh to review this revision.')
        return
      }
      const nextPath=next.files.find(f=>f.path===path)?.path||next.files[0]?.path
      const unchanged=background&&state&&state.stamp===next.stamp&&state.reviewedAt===next.reviewedAt&&
        state.basis===next.basis&&JSON.stringify(state.notes)===JSON.stringify(next.notes)
      if(unchanged){state.version=next.version;state.notesVersion=next.notesVersion;state.checkpointVersion=next.checkpointVersion}
      if(unchanged&&stream&&!(await streamChanged(signal)))return
      if(id!==request||diff.querySelector('.rd-composer'))return
      const restore=background&&stream?Math.max(0,diff.scrollTop-(diff.querySelector('.rv-active-file')?.offsetTop||0)):0
      if(!unchanged||stream)release()
      checkout=next
      onCheckout?.(next)
      state=next
      if(!onlyFile&&(!background||unchanged&&stream))graph.reset()
      graph.sync(next,activeView,activeView==='reviewed'?next.checkpointVersion:target)
      const scope='atlas.localViewed.'+next.reviewId+'.'+activeView
      if(scope!==reviewScope){
        viewed.clear()
        reviewScope=scope
        try{
          for(const [name,version] of JSON.parse(localStorage.getItem(scope)||'[]'))viewed.set(name,version)
        }catch{viewed.clear()}
      }
      if(focus)hideViewed=false
      if(viewed.size){
        const versions=new Map(next.files.map(f=>[f.path,f.version]))
        const previous=viewed.size
        for(const [name,version] of viewed)if(!versions.has(name)||versions.get(name)!==version)viewed.delete(name)
        if(previous!==viewed.size)saveViewed()
      }
      if(focus?.agent&&path!==nextPath){
        notice('The requested file is not in the current diff.')
        path=null
        renderList()
        diff.textContent='Choose a changed file from the list.'
        return
      }
      if(focus&&path!==nextPath){
        showNotes=true
        notice('The file is no longer in this comparison. The original comment is still available.')
      }
      path=nextPath
      if(!unchanged||continuous)renderList()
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
      if(!background){diff.textContent='Reading changes…';rendered=null}
      const file=await filePatch(state.files.find(f=>f.path===path),isFull(path),signal)
      if(id!==request||diff.querySelector('.rd-composer'))return
      if(unchanged&&file.stamp===diff.dataset.stamp)return
      rendered=renderFile(file,focus)
      diff.dataset.stamp=file.stamp
      const el=diff.querySelector('.rd-scroll')
      if(background&&el&&scroll)el.scrollTop=scroll
    }catch(e){
      if(id!==request)return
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
    const confirm=document.createElement('dialog')
    confirm.className='lc-preview'
    confirm.innerHTML='<h2>'+(save?'Mark working tree reviewed?':'Delete saved review?')+'</h2><p>'+
      (save?'Save all edits on this branch, including untracked files, in local app storage. This replaces your previous review. Git stays unchanged.':
        'Only the saved comparison will be deleted. Comments and working files will be kept.')+'</p>'+
      '<div><button data-cancel>Cancel</button><button data-confirm>'+(save?'Mark reviewed':'Delete review')+'</button></div>'
    root.append(confirm)
    confirm.onclick=e=>{
      if(e.target.closest('[data-cancel]'))confirm.close()
      if(e.target.closest('[data-confirm]'))confirm.close('yes')
    }
    confirm.addEventListener('cancel',e=>e.stopPropagation())
    confirm.showModal()
    await new Promise(resolve=>confirm.addEventListener('close',resolve,{once:true}))
    confirm.remove()
    if(confirm.returnValue!=='yes'||!state||!root.open)return
    busy=true
    updateCheckpointControls()
    try{
      await post(action,{preview:state.stamp})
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
  filters.oninput=()=>{if(state&&canLeave())renderList()}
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
    if(viewed.has(name))viewed.delete(name)
    else viewed.set(name,entry.version)
    saveViewed()
    renderList()
    if(!stream&&hideViewed&&viewed.has(path)&&order.length)selectFile(order[0])
  }
  find('[data-rv=hide-viewed]').onclick=()=>{
    if(!state||!canLeave())return
    hideViewed=!hideViewed
    renderList()
    if(!stream&&hideViewed&&viewed.has(path)&&order.length&&!showNotes)selectFile(order[0])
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
