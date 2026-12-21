import {renderDiff} from './diff.js'
import {patchModel} from './diff-model.js'
import {anchorAt,localDrafts,placeNote} from './local-anchors.js'
import {reviewFileTree,renderFileTree} from './review-files.js'

const views={all:['HEAD','Working tree'],staged:['HEAD','Index'],unstaged:['Index','Working tree'],branch:['Merge base','Working tree']}
const statusLabel={added:'A',removed:'D',modified:'M',renamed:'R',untracked:'?',conflict:'!'}

export function localReview({nav,icon,esc,getStatus}){
  const tab=document.querySelector('.workspaceNav [data-rv=local]')
  const tabs=tab.closest('.workspaceNav')
  const root=document.createElement('dialog')
  root.id='localReview'
  root.setAttribute('aria-label','Local changes')
  root.innerHTML='<div class="rv-top"><button data-exit title="Close local review (Esc)">'+icon('x')+'</button></div>'+
    '<div class="lc-controls"><strong>'+icon('git-branch')+'<span></span></strong>'+
    '<select aria-label="Compare changes"><option value="all">All edits</option><option value="staged">Staged</option><option value="unstaged">Unstaged</option><option value="branch">Branch changes</option></select>'+
    '<input aria-label="Base ref" placeholder="Base branch" hidden><button data-reload title="Refresh local changes">'+icon('refresh-cw')+'</button>'+
    '<span class="lc-meta clip"></span><button data-full aria-pressed="false">Full file</button>'+
    '<button data-notes aria-pressed="false">Comments</button><button data-agent disabled>'+icon('copy')+'Copy for agent</button></div>'+
    '<div class="lc-notice" role="status" hidden></div><div class="lc-main"><div class="rv-files rv-tree-mode">'+
    '<input type="search" aria-label="Filter local files" placeholder="Filter files"><div class="lc-list"></div><div class="lc-private">Local only · No GitHub posts</div></div>'+
    '<div class="lc-diff"></div></div>'
  document.body.append(root)
  const find=s=>root.querySelector(s)
  const mode=find('select'),base=find('[aria-label="Base ref"]'),filters=find('[type=search]'),diff=find('.lc-diff')
  const list=find('.lc-list'),agent=find('[data-agent]'),notesButton=find('[data-notes]'),fullButton=find('[data-full]')
  const collapsed=new Set()
  let state,path,full=false,showNotes=false,prior,request=0,controller,timer,busy=false,activeView='all',target='',rendered,checkout
  function notice(text=''){
    find('.lc-notice').textContent=text
    find('.lc-notice').hidden=!text
  }
  async function post(action,data={},signal){
    const response=await fetch('/api/local',{method:'POST',signal,
      headers:{'Content-Type':'application/json','X-CodeAtlas-Session':getStatus().stats.serverId},
      body:JSON.stringify({action,view:activeView,target,...(action==='list'||action==='context'?{}:{head:state.head,branch:state.branch}),...data})})
    const result=await response.json().catch(()=>null)
    if(!response.ok)throw Error(result?.error||'Local review unavailable. Refresh to retry.')
    return result
  }
  function canLeave(){
    if(!diff.dataset.dirty&&!diff.querySelector('.rd-composer'))return true
    notice('Save your local comment, keep the draft or discard it first.')
    return false
  }
  function close(){
    if(!canLeave())return false
    request++
    controller?.abort()
    clearInterval(timer)
    root.close()
    nav.show(prior.host,prior.view)
    if(location.hash==='#local')history.replaceState(null,'',location.pathname+location.search)
    diff.replaceChildren()
    state=null
    return true
  }
  function open(){
    if(tab.hidden||root.open)return
    prior={host:tabs.parentNode,view:tabs.querySelector('[aria-current=page]')?.dataset.rv||'close'}
    nav.show(find('.rv-top'),'local')
    root.showModal()
    void refresh()
    timer=setInterval(()=>{if(!document.hidden&&!busy&&!diff.querySelector('.rd-composer')&&!root.querySelector('dialog[open]'))void refresh(true)},15000)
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
    if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='f'&&!event.target.closest('textarea')){
      event.preventDefault();rendered?.find()
    }
  })
  root.addEventListener('cancel',e=>{e.preventDefault();close()})
  find('[data-exit]').onclick=close
  window.addEventListener('atlas-local-review',open)
  function openNotes(){return state.notes.filter(note=>!note.resolved)}
  function renderList(){
    const notes=openNotes()
    notesButton.textContent='Comments · '+notes.length
    agent.disabled=!notes.length
    const query=filters.value.toLowerCase()
    const files=state.files
    const {tree}=reviewFileTree(files)
    const html=renderFileTree(tree,(index,depth)=>{
      const f=files[index]
      if(!f.path.toLowerCase().includes(query))return ''
      const count=notes.filter(n=>n.path===f.path).length
      return '<button class="lc-file" data-file="'+index+'" style="--depth:'+depth+'" aria-current="'+(f.path===path)+'" title="'+esc(f.path)+'">'+
        '<b class="'+f.status+'">'+statusLabel[f.status]+'</b><span class="clip">'+esc(f.path.split('/').pop())+'</span>'+(count?'<small>'+count+'</small>':'')+'</button>'
    },query?new Set():collapsed,icon,esc)
    list.innerHTML=html||'<p>'+(files.length?'No matching files':'No changes')+'</p>'
    const count=files.length
    find('.lc-meta').textContent=(activeView==='branch'?state.basis.slice(0,8)+' → ':'')+state.head.slice(0,8)+' · '+count+(count===1?' file':' files')
    find('.lc-controls strong span').textContent=state.branch
    find('.lc-controls strong').title=state.root
    fullButton.disabled=!path||showNotes
    fullButton.setAttribute('aria-pressed',String(full))
    notesButton.setAttribute('aria-pressed',String(showNotes))
  }
  function renderNotes(){
    rendered=null
    diff.innerHTML='<div class="lc-notes"><h2>Open local comments</h2>'+
      (openNotes().map((note,i)=>'<article><button data-go="'+i+'">'+esc(note.path)+' · '+note.line+(note.endLine>note.line?'–'+note.endLine:'')+' · '+note.view+'</button><small>'+note.head.slice(0,8)+'</small>'+
        '<button data-resolve="'+i+'">'+icon('check')+'Resolve</button><p>'+esc(note.body)+'</p><code>'+esc(note.text)+'</code></article>').join('')||'<p>Use + beside a diff line to leave a private comment.</p>')+'</div>'
  }
  function renderFile(file,focus){
    const model=patchModel(file)
    const place=n=>placeNote(n,file,model,activeView)
    const comments=openNotes().filter(n=>n.path===file.path).map(place)
    const mark=focus&&place(focus)
    rendered=renderDiff(diff,{
      file,comments,canComment:!file.binary,reviewer:{local:true},sides:{left:views[activeView][0],right:views[activeView][1]},
      focusLine:mark&&!mark.outdated?mark.line:undefined,focusSide:mark?.side,
      draftStore:localDrafts(state.reviewId,activeView,file.path),
      onDraftChange:message=>notice(message||''),
      async onComment(comment){
        const {notes,added}=await post('add',{...comment,previousPath:file.previousPath,patch:file.stamp,full,...anchorAt(model,comment.side,comment.line,comment.endLine)})
        state.notes=notes
        renderList()
        return place(added)
      }
    })
    if(mark?.outdated)notice('Outdated comment · the line no longer matches uniquely. See Comments for the original text.')
  }
  async function refresh(background=false,focus=null,onlyFile=false){
    if(!background&&!canLeave()){mode.value=activeView;return}
    const id=++request
    controller?.abort()
    controller=new AbortController()
    const {signal}=controller
    busy=true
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
      if(background&&state&&(next.branch!==state.branch||next.head!==state.head)){
        notice('Checkout changed to '+next.branch+' · '+next.head.slice(0,8)+'. Refresh to review this revision.')
        return
      }
      const nextPath=next.files.find(f=>f.path===path)?.path||next.files[0]?.path
      const unchanged=background&&JSON.stringify(state)===JSON.stringify(next)
      checkout=next
      state=next
      if(focus&&path!==nextPath){
        showNotes=true
        notice('The file is no longer in this comparison. The original comment is still available.')
      }
      path=nextPath
      if(!unchanged)renderList()
      if(showNotes){if(!unchanged)renderNotes();return}
      if(!path){
        if(!unchanged)diff.innerHTML='<div class="lc-empty"><strong>No changes in this view</strong><p>Already committed? Compare this branch with its base.</p><button data-branch>Branch changes</button></div>'
        return
      }
      if(!background){diff.textContent='Reading changes…';rendered=null}
      const file=await post('file',{path,full,previousPath:state.files.find(f=>f.path===path)?.previousPath},signal)
      if(id!==request||diff.querySelector('.rd-composer'))return
      if(unchanged&&file.stamp===diff.dataset.stamp)return
      renderFile(file,focus)
      diff.dataset.stamp=file.stamp
      const el=diff.querySelector('.rd-scroll')
      if(background&&el&&scroll)el.scrollTop=scroll
    }catch(e){
      if(id!==request)return
      notice(e.message)
      if(!background){
        diff.textContent='Refresh to retry.'
        if(!onlyFile){state=null;list.replaceChildren();agent.disabled=true}
      }
    }finally{
      if(id===request)busy=false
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
  filters.oninput=()=>{if(state)renderList()}
  list.onclick=e=>{
    if(!state||!canLeave())return
    const folder=e.target.closest('[data-rvdir]'),file=e.target.closest('[data-file]')
    if(folder){
      const id=Number(folder.dataset.rvdir)
      if(collapsed.has(id))collapsed.delete(id)
      else collapsed.add(id)
      renderList()
    }
    if(file){
      path=state.files[Number(file.dataset.file)].path
      showNotes=false
      void refresh(false,null,true)
    }
  }
  fullButton.onclick=()=>{if(state&&canLeave()){full=!full;void refresh(false,null,true)}}
  notesButton.onclick=()=>{if(state&&canLeave()){showNotes=!showNotes;void refresh(false,null,true)}}
  diff.addEventListener('click',async e=>{
    if(e.target.closest('[data-branch]'))selectView('branch')
    const button=e.target.closest('[data-resolve],[data-go]')
    if(!button||!state)return
    const note=openNotes()[Number(button.dataset.resolve??button.dataset.go)]
    if(button.hasAttribute('data-go')){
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
      dialog.innerHTML='<h2>Share local review</h2><p>Check these excerpts before sharing. Only open comments are included.</p>'+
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
    active:()=>root.open,
    label:(branch,sha)=>branch==='HEAD'&&checkout?.head===sha?checkout.branch:branch,
    enable(allowed,start){
      tab.hidden=!allowed
      if(!allowed)return
      if(start)open()
      post('context').then(info=>{
        checkout=info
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
