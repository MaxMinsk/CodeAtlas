import {privateReview} from './private-review.js'
import {reviewDecision} from './review-decision.js'
import {renderDiff} from './diff.js'
import {hasReviewLine,blameAddition} from './diff-model.js'
import {reviewMarks,reviewVersions} from './review-marks.js'
import {openFileHistory} from './file-history.js'
import {reviewStream} from './review-stream.js'
import {reviewFocus} from './review-focus.js'
import {readingChanges} from './review-loading.js'
import {workspaceNav} from './workspace-nav.js'
import {shortcut} from './editor-keys.js'
import {githubDiffLinks} from './line-menu.js'
import {renderCommentBody,commentPreview} from './comment-markdown.js'
import {createDiffPreferences} from './diff-preferences.js'
import {avatar} from './avatars.js'
import {reviewNavigation,reviewQueue,indexLabel,readyRevision} from './review-navigation.js'
import {reviewCache,mergeReview} from './review-cache.js'
import {collapseFile,defaultMasks} from './review-tools.js'
import {reviewWorkspace} from './review-workspace.js'
import {reviewPositions} from './review-position.js'
import {pickPullCommit} from './pull-commits.js'
import {commitGraph,captureLog,restoreLog} from './commit-graph.js'
import {attachCommitPane} from './commit-pane.js'
import {reviewFileLayout,reviewFileOrder,reviewFileTree,renderFileTree,reviewFlowControls,reviewLayoutControls} from './review-files.js'
import {assemblyFile,assemblyPaths,assemblyOwners,mapRequests} from './review-assemblies.js'

const draftPrefix='atlas.reviewDraft.'
// CodeAtlas issues a new provider ID even when switching back to the same verified login.
// Keep its original draft namespace within this server session, never for publishing.
export function draftAccount({accountId,reviewer},serverId,storage=()=>sessionStorage){
  if(!accountId||!reviewer||!serverId)return accountId
  try{
    const session=storage()
    const key='atlas.draftAccount.'+JSON.stringify([serverId,reviewer.toLowerCase()])
    const original=session.getItem(key)
    if(original)return original
    session.setItem(key,accountId)
  }catch{/* The composer will report any storage failure on input. */}
  return accountId
}

const draftKey=({repo,number,head,path,accountId},target)=>
  draftPrefix+JSON.stringify([repo,number,head,path,accountId])+'.'+JSON.stringify([target.line,target.side,target.commentId||0])

// Include older heads for manual recovery only. Never let one damaged record hide the others.
export function reviewDrafts({repo,number,accountId},storage=()=>sessionStorage){
  const drafts=[]
  if(!repo||!number||!accountId)return drafts
  const prefix=draftPrefix+JSON.stringify([repo,number]).slice(0,-1)+','
  try{
    const session=storage()
    for(let i=0;i<session.length;i++){
      const name=session.key(i)
      if(!name?.startsWith(prefix))continue
      try{
        const [,,head,path,account]=JSON.parse(name.slice(draftPrefix.length,name.lastIndexOf('].[')+1))
        if(account!==accountId||!head||!path||typeof head!=='string'||typeof path!=='string')continue
        const {target,body,updated}=JSON.parse(session.getItem(name))
        if(!target||name!==draftKey({repo,number,head,path,accountId},target)||typeof body!=='string'||!body||
          !Number.isFinite(updated)||updated<=0||!['LEFT','RIGHT'].includes(target.side)||
          !Number.isSafeInteger(target.line)||target.line<0||
          (target.commentId
            ? !Number.isSafeInteger(target.commentId)||target.commentId<1
            : target.line===0||typeof target.text!=='string'))continue
        drafts.push({head,path,target,body,updated})
      }catch{continue}
    }
  }catch{return []}
  return drafts.sort((a,b)=>b.updated-a.updated)
}

export function githubDrafts(scope, storage=()=>sessionStorage){
  const {repo,number,head,path,accountId}=scope
  if(!repo||!number||!head||!path||!accountId)return null
  return {
    error:'',
    load(target){
      return reviewDrafts(scope,storage).find(d=>d.head===head&&d.path===path&&
        (!target||d.target.line===target.line&&d.target.side===target.side&&
          (target.commentId===undefined||target.commentId===(d.target.commentId||0))))
    },
    save(target,body){
      this.error=''
      this.unverified=false
      try{
        const session=storage()
        const key=draftKey(scope,target)
        const value=body?JSON.stringify({target,body,updated:Date.now()}):null
        if(body)session.setItem(key,value)
        else session.removeItem(key)
        this.unverified=Boolean(body)
        if(session.getItem(key)===value){
          this.unverified=false
          return true
        }
        this.error='Could not verify the change in tab storage.'
      }catch(error){
        this.error=error.name==='QuotaExceededError'?'Tab storage is full.':
          error.name==='SecurityError'?'The browser blocked tab storage.':'Tab storage is unavailable.'
      }
      return false
    }
  }
}

export function createReviews({getStatus,currentPath,openFile,toast,icon,esc,snippet,chooseReviewAccount,branches,search,assemblies,nav=workspaceNav(icon)}){
  const root=document.getElementById('reviews')
  const find=selector=>root.querySelector(selector)
  const many=selector=>Array.from(root.querySelectorAll(selector))
  const control=(name,label,glyph='')=>'<button type="button" data-rv="'+name+'">'+(glyph?icon(glyph):'')+label+'</button>'
  const note=text=>'<div class="rv-note">'+esc(text)+'</div>'
  const loading=text=>'<div class="rv-note rv-busy">'+text+'</div>'
  const base=path=>path.split('/').pop()
  const date=s=>s?esc(String(s).slice(0,10)):''
  const states={open:'Open',merged:'Merged',closed:'Closed',all:'All',unknown:'Unverified'}
  const chip=p=>'<span class="rv-state rv-'+esc(p.state)+'">'+(p.draft?'Draft':states[p.state]||'Unknown')+'</span>'
  const link=url=>/^https:\/\/github\.com\//.test(url)?'<a href="'+esc(url)+'" target="_blank" rel="noopener noreferrer">GitHub ↗</a>':''
  const short=id=>id?.slice(0,8)
  const githubSetup='Choose a review account in the PR or in Project settings → Git & GitHub.'
  const canChooseAccount=row=>row?.number&&row.repo===config.origin&&!config.demo&&!config.offline
  const readOnlyReason=(row,data)=>row.source==='git'?'Only Git refs are available. Comments require GitHub API access.':
    data.readOnlyReason||'GitHub comments are unavailable for this account or the PR is locked.'
  function reviewAccount(row,data){
    if(!row.number||row.source==='demo')return ''
    const author=data.canComment&&data.reviewer?'Posting as @'+esc(data.reviewer):''
    if(!canChooseAccount(row))return author?'<span class="clip">'+author+'</span>':''
    const title=author?'Change review account · @'+data.reviewer:readOnlyReason(row,data)
    return '<button type="button" data-rv="account" aria-haspopup="dialog" title="'+esc(title)+'">'+
      (author||'Choose review account')+'</button>'
  }
  const active=()=>root.open
  const dirty=()=>!!find('[data-dirty="true"]')
  const mobile=()=>matchMedia('(max-width:849px)').matches
  const filesOverlay=matchMedia('(max-width:1080px)')
  let config,view,repo='',author='',query='',state='all',path='',preferred='',rows=[],selected,details,focused=-1
  let generation=0,detailId=0,fileId=0,lastHash='',timer,refreshTimer,obsolete=false,loadingList=false
  const authors=new Set(),commitAuthors=new Set()
  let commitAuthor="",commitQuery="",fileQuery=""
  const restoredLog=history.state?.commitLog
  let unfilteredLog=null
  function logPosition(){
    return {anchors:captureLog(find('.rv-list')),depth:rows.length}
  }
  function reloadLog(url){
    if(!active()||view!=='commits'||!details?.sha)return false
    savePosition()
    const commitLog={...logPosition(),repository:getStatus().stats.repositoryKey,id:details.sha,
      path,commitAuthor,commitQuery,unfilteredLog}
    history.replaceState({commitLog},'',url)
    location.reload()
    return true
  }
  let marks,viewed=new Set(),updated=new Set(),onlyUpdated=false
  let anchor,diffView,commentFiles=new Map(),refreshing,blockedAccount
  let draftScope,resume,commentFilter='',commentKinds=new Map()
  let requestedByMe=false,hideViewed=false,chosenCommit,returnToRow
  const layout=reviewFileLayout()
  const keyboard=reviewFocus(root,toggleViewed)
  const backSteps=[],forwardSteps=[]
  let outside=-1,matches=[],unreadEnd=false,splitRestore
  const collapsedFolders=new Set(),filteredFolders=new Set()
  const closedFolders=()=>fileQuery||commentFilter||onlyUpdated?filteredFolders:collapsedFolders
  let hierarchy,flatOrder=[],fileOrder=[]
  const treeMode=()=>!!hierarchy&&layout.mode==='tree'
  const positions=reviewPositions()
  const workspace=reviewWorkspace(request,getStatus)
  let resumeScope,masks=defaultMasks,saveTimer
  function remember(index,scroll,folds){
    const path=details?.files[index]?.path
    if(!path||!scroll||!folds)return
    positions.save(positionKey(),path,scroll,folds)
    if(!resumeScope)return
    workspace.save(resumeScope,{path,continuous,top:Math.max(0,scroll.scrollTop),left:Math.max(0,scroll.scrollLeft),
      folded:folds.file,full:!!folds.full,hunks:folds.hunks.slice(0,256),...diffView?.visibleLine?.()})
  }
  function scheduleSave(){
    if(!resumeScope)return
    clearTimeout(saveTimer)
    saveTimer=setTimeout(savePosition,350)
  }
  root.addEventListener('scroll',e=>{
    if(e.target.matches?.('.rv-stream,.rd-scroll'))scheduleSave()
  },true)
  root.addEventListener('click',e=>{
    if(e.target.closest('.rd-file-toggle,.rd-reveal-file,.rd-hunk'))scheduleSave()
  })
  let stream,continuous=true
  try{continuous=localStorage.getItem('atlas.reviewFlow')!=='single'}catch{}
  const multi=()=>selected?.number&&details?.files.length>1
  const positionKey=()=>JSON.stringify([getStatus().stats.repositoryKey,selected.source,rowKey(selected),
    details.reviewer||selected.accountId,details.headSha||details.sha,details.pullHead,details.baseSha,multi()&&continuous?'all':'single'])
  function savePosition(){
    clearTimeout(saveTimer)
    if(stream)return stream.save()
    if(!details||!diffView)return
    remember(focused,find('.rd-scroll'),diffView.folds?.())
  }
  const cache=reviewCache(()=>getStatus().stats.serverId)
  const revisions=reviewQueue(request)
  let listRead,detailRead,fileRead,opening,checking,stale,latestMonitor
  const graphRequests=mapRequests()
  let graphOpen=false
  let detachCommitPane
  function leaveFile(){
    diffView?.closeFind?.()
    savePosition()
    stream?.dispose()
    stream=null
    if(opening&&find('.rv-notice'))find('.rv-notice').hidden=true
    fileRead?.abort()
    fileRead=new AbortController()
    opening=null
  }
  let questions
  function leaveDetail(){
    questions?.close()
    questions=null
    graphRequests.cancel()
    backSteps.length=forwardSteps.length=0
    outside=-1
    unreadEnd=false
    splitRestore=null
    find('.rv-draft-exit')?.close()
    find('.rv-commits')?.close()
    const live=find('.rv-live')
    if(live&&checking){live.classList.remove('rv-checking');live.textContent=''}
    leaveFile()
    resumeScope=null
    revisions.release()
    detailRead?.abort()
    detailRead=new AbortController()
    checking=stale=refreshing=null
    detailId++;fileId++
  }
  function notesKey(){return 'atlas.demoNotes.'+rowKey(selected)+'.'+details.headSha}
  function demoNotes(){
    try{
      const notes=JSON.parse(sessionStorage.getItem(notesKey())||'[]')
      return Array.isArray(notes)?notes.filter(n=>n&&typeof n.body==='string'&&typeof n.path==='string'):[]
    }catch{return []}
  }
  function toggleViewed(index=focused){
    const file=details?.files[index]
    if(!file||!marks)return
    const changed=updated.has(file.path)
    marks.toggle(file.path)
    unreadEnd=false
    if(index===outside)outside=-1
    if(!updated.size)onlyUpdated=false
    if(hideViewed||changed)renderFiles()
    else markFile()
    if(onlyUpdated&&!stream&&focused===index&&matches.length&&!dirty())void showFile(matches[0])
    find('.rv-announcement').textContent=base(file.path)+(viewed.has(file.path)?' marked viewed':' marked unread')
  }
  const staleMessage='The indexed revision changed. Return to code to load the new version.'
  function outdated(){
    obsolete=true
    cache.clear()
    revisions.release()
    const notice=find('.rv-notice')
    if(notice){notice.hidden=false;notice.textContent=view==='commits'?'Index changed. Refresh to reload the commit log.':staleMessage}
  }
  function accountChanged(data){
    cache.clear()
    blockedAccount=data
    find('.rd-drafts')?.close()
    markDrafts()
    const notice=find('.rv-notice')
    notice.hidden=false
    notice.textContent=dirty()
      ?'The GitHub account changed. Keep or discard your draft, then refresh this review.'
      :'The GitHub account changed. Refresh this review before publishing comments.'
  }
  function proceed(){
    if(!dirty())return true
    const input=find('[data-dirty=true] .rd-input')
    input?.focus()
    const notice=find('.rv-notice')
    notice.hidden=false
    notice.textContent=input?.disabled?'Wait for the comment to finish saving.':
      input?.closest('.rd-private-form')?'Save or discard your private question before leaving.':
      'Choose Keep draft to leave without posting, or Discard draft to delete your text.'
    notice.dataset.draftMessage=notice.textContent
    return false
  }
  function close(){
    if(!proceed())return
    if(selected?.number&&details&&blockedAccount!==details)
      returnToRow={number:selected.number,repo:selected.repo,prCommit:chosenCommit}
    if(details?.pull&&draftScope&&blockedAccount!==details){
      const drafts=reviewDrafts(draftScope)
      const latest=drafts.find(d=>d.head===details.headSha)
      if(drafts.length)resume={number:selected.number,repo:selected.repo,source:selected.source,
        preferred:latest?.path||details.files[focused]?.path,anchor:latest?{...latest.target,head:latest.head}:anchor}
    }
    generation++;listRead?.abort();leaveDetail()
    clearInterval(refreshTimer);clearTimeout(timer)
    nav.show()
    detachCommitPane?.()
    detachCommitPane=null
    root.close()
    root.replaceChildren()
    history.replaceState(null,'',location.pathname+location.search+lastHash)
    if(obsolete)location.reload()
  }
  window.addEventListener('beforeunload',event=>{
    if(dirty()){event.preventDefault();event.returnValue=''}
  })
  window.addEventListener('pagehide',()=>{if(active())savePosition();revisions.release()})
  root.addEventListener('cancel',e=>{e.preventDefault();close()})
  async function request(route,params={},body,signal,stream){
    const s=getStatus()
    const url='/api/'+route+'?'+new URLSearchParams({sha:s.sha,...params})
    const keepalive=route==='revision/release'||body?.action==='review-save'||body?.action==='review-viewed'
    const response=await fetch(url,{cache:'no-store',signal,keepalive,...(body?{
      method:'POST',headers:{'Content-Type':'application/json','X-CodeAtlas-Session':s.stats.serverId},
      body:JSON.stringify(body)
    }:{})})
    if(stream&&response.ok&&response.headers.get('Content-Type')?.includes('application/x-ndjson'))
      return stream(response.body)
    const data=await response.json().catch(()=>null)
    signal?.throwIfAborted()
    if(!response.ok)throw Object.assign(Error(data?.error||'Unable to load review ('+response.status+')'),
      {status:response.status,retryable:data?.retryable===true})
    return data
  }
  function editorParams(hash){
    const params=new URLSearchParams(hash.slice(1))
    for(const key of ['pr','repo','source','prCommit','commit','diff','diffLine','diffSide','diffHead'])params.delete(key)
    return params
  }
  function setLink(){
    if(!selected)return
    const params=editorParams(lastHash)
    if(view==='pulls'){
      params.set('pr',selected.number)
      params.set('repo',selected.repo)
      params.set('source',selected.source)
      if(details?.pullHead)params.set('prCommit',details.sha)
    }else params.set('commit',selected.sha)
    const current=details?.files[focused]
    if(current)params.set('diff',current.path)
    if(anchor){
      params.set('diffLine',anchor.line)
      params.set('diffSide',anchor.side)
      params.set('diffHead',details.headSha||details.sha)
    }
    history.replaceState(null,'','#'+params)
    const copy=find('[data-rv="copy"]')
    if(copy){
      const line=anchor?' · '+(anchor.side==='LEFT'?'old ':'')+'L'+anchor.line:''
      copy.title='Copy CodeAtlas link'+(current?' · '+current.path:'')+line
      copy.innerHTML=icon('link')+'Copy link'+line
    }
  }
  function localRevision(){
    return details && (!selected.number||selected.repo===config.origin) ? details.headSha||details.sha : null
  }
  function revisionParams(id,row){
    const pullHead=details.pullHead||(details.headSha&&id!==details.headSha?details.headSha:null)
    return row.number?{id,number:row.number,repo:row.repo,source:row.source,
      ...(pullHead?{pullHead}:{})}:{id}
  }
  async function changedAssemblies(parent=false){
    const data=details,row=selected
    const sha=parent?data?.parent:localRevision()
    if(!sha||obsolete||!assemblies||graphOpen)return
    const {paths,unique,omitted}=assemblyPaths(data.files,parent)
    if(!unique.length)return
    const button=find('[data-rv="'+(parent?'parent-map':'change-map')+'"]')
    const notice=find('.rv-notice')
    const task=graphRequests.start(button)
    if(!task)return
    const {signal}=task
    const current=()=>active()&&!obsolete&&data===details&&!signal.aborted&&blockedAccount!==data&&stale!==data
    const report=label=>{
      if(!current())return
      button.textContent=short(sha)+' · '+label+' ×'
    }
    try{
      report('Preparing…')
      await readyRevision({params:revisionParams(sha,row),current,request,getStatus,queue:revisions,onMonitor:monitor},report)
      const {changed,partial,focus}=await assemblyOwners(unique,sha,request,signal,current)
      if(!current())return
      if(!changed.size)throw Error('No active assemblies own the changed files at '+short(sha)+'.')
      graphOpen=true
      await assemblies(focus(paths[focused]),{
        sha,changed,view,partial:data.truncated||partial||omitted,
        label:parent?'Parent':data.pull?'PR #'+row.number:'Commit',
        restore(){graphOpen=false;if(active())nav.show(find('.rv-top'),view)},
        openFile:path=>current()&&browse(1,{file:path},sha)
      })
    }catch(error){
      if(!current())return
      notice.hidden=false
      notice.textContent=error.status===404?'No Unity graph at '+short(sha)+'.':error.message
    }finally{
      task.finish()
    }
  }
  function searchRevision(mode){
    const data=details,sha=localRevision(),row=selected
    if(!sha){
      const notice=find('.rv-notice')
      notice.hidden=false
      notice.textContent=row?'Open this repository locally to search its code.':'Select a review or commit to search its revision.'
      return
    }
    const current=()=>active()&&!obsolete&&details===data&&blockedAccount!==data&&stale!==data
    const params=revisionParams(sha,row)
    search(mode,{
      sha,label:row.number?'PR #'+row.number:'Commit',
      async status(signal){
        if(!current())throw Error('Review changed. Reopen search.')
        const read=()=>request('status',{revision:sha,sha},null,signal)
        try{return await read()}
        catch(e){
          if(e.status!==410||!current())throw e
          revisions.forget(sha)
          try{await revisions.prepare({...params,keepSource:true})}
          catch(failure){
            if(failure.status===409&&failure.retryable)return {ready:false,stats:{overall:0}}
            throw failure
          }
          signal.throwIfAborted()
          return read()
        }
      },
      results:(q,scope,signal)=>request('search',{q,scope,sha},null,signal),
      open:hit=>current()&&browse(hit.line,hit,sha)
    })
  }
  function commentLocations(){
    if(!details.pull||!localRevision())return
    return {repo:selected.repo,open:hit=>browse(hit.line,hit,hit.commit)}
  }
  function confirmBrowse(){
    const data=details
    if(!data||stale===data||blockedAccount===data||find('[data-dirty=true] .rd-input:disabled,[data-dirty=true] .rd-private-form')){
      proceed()
      return false
    }
    const prompt=document.createElement('dialog')
    prompt.className='rv-draft-exit'
    prompt.setAttribute('aria-labelledby','rv-draft-question')
    prompt.innerHTML='<strong id="rv-draft-question">Keep your draft and open code?</strong>'+
      '<p>Comments stay in this tab. Nothing will be posted to GitHub.</p><div>'+
      control('edit','Continue editing')+control('keep','Keep draft &amp; open code')+'</div>'
    root.append(prompt)
    return new Promise(resolve=>{
      prompt.addEventListener('close',()=>{
        prompt.remove()
        if(details===data&&dirty())find('[data-dirty=true] .rd-input')?.focus()
        resolve(prompt.returnValue==='saved')
      },{once:true})
      prompt.onclick=e=>{
        const button=e.target.closest('button')
        if(!button)return
        e.stopPropagation()
        if(button.dataset.rv==='edit'||details!==data||obsolete||blockedAccount===data||stale===data)
          return prompt.close()
        // Several comment editors may be mounted in All files. Each must
        // verify storage using its original account, revision and line.
        if(stream)stream.each(view=>view.keepDraft())
        else diffView?.keepDraft()
        prompt.close(dirty()?'':'saved')
      }
      prompt.showModal()
    })
  }
  async function browse(line,hit,id=localRevision()){
    if(!id||obsolete||opening)return
    const seq=fileId
    const data=details,index=focused
    const target=details.files[focused]
    const path=hit?.file||(!target?.binary&&target?.status!=='removed'?target?.path:null)
    if(dirty()&&(!await confirmBrowse()||obsolete||data!==details||seq!==fileId||dirty()))return
    if(stream&&focused!==index)stream.jump(index)
    if(!selected.number&&id===getStatus().sha&&path){
      close()
      if(!obsolete)await openFile(hit||{file:path,line})
      return
    }
    const notice=find('.rv-notice')
    opening=id
    notice.hidden=false
    notice.textContent='Preparing '+short(id)+'…'
    try{
      for(;;){
        try{
          const result=await revisions.prepare(revisionParams(id,selected))
          if(result.sha!==id)throw Error('The revision changed. Refresh the review.')
          break
        }catch(error){
          if(error.status!==409||!error.retryable)throw error
          notice.textContent='Waiting for an index slot · opening automatically…'
          await new Promise(done=>setTimeout(done,1500))
          if(seq!==fileId||obsolete)return
        }
      }
      if(seq!==fileId||obsolete||details!==data||blockedAccount===data||stale===data||!proceed())return
      const url=new URL('/',location.origin)
      url.searchParams.set('revision',id)
      if(selected.number){
        url.searchParams.set('pullHead',data.pullHead||data.headSha)
        const renamed=path&&data.files.find(f=>f.path===path&&f.previousPath)
        if(renamed){
          url.searchParams.set('renamedTo',renamed.path)
          url.searchParams.set('renamedFrom',renamed.previousPath)
        }
      }
      if(data.pull&&data.headSha===id&&data.head)url.searchParams.set('prHead',data.head)
      savePosition()
      url.searchParams.set('back',location.hash.slice(1))
      if(path)url.hash=new URLSearchParams({file:path,line:hit?.line||line||1,col:hit?.column||1,
        ...(hit?.endLine?{endLine:hit.endLine,source:1}:{})})
      cache.remember(selected,data,new URLSearchParams(location.hash.slice(1)).toString())
      location.assign(url)
    }catch(error){
      if(seq===fileId)notice.textContent=error.message
    }finally{if(seq===fileId)opening=null}
  }
  function shell(){
    detachCommitPane?.()
    root.classList.remove('rv-chosen')
    root.innerHTML='<div class="rv-top">'+
      '<div class="spacer"></div><span class="rv-live"></span>'+
      '<button type="button" popovertarget="rv-shortcuts" title="Review shortcuts" aria-label="Review shortcuts">'+icon('keyboard')+'</button>'+
      '<div id="rv-shortcuts" popover><strong>Review shortcuts</strong>'+
      '<div>Next file <kbd>J</kbd></div><div>Previous file <kbd>K</kbd></div>'+
      '<div>Search this revision <kbd>'+shortcut('Ctrl+K')+'</kbd></div>'+
      '<div>Find in diff <kbd>'+shortcut('Ctrl+F')+'</kbd></div><div>Switch panel <kbd>F6</kbd></div>'+
      '<div>Back / forward <kbd>'+shortcut('Alt+←')+' / '+shortcut('Alt+→')+'</kbd></div>'+
      '<div>Next change <kbd>F7</kbd></div><div>Previous change <kbd>Shift F7</kbd></div>'+
      (view==='pulls'?'<div>Toggle viewed <kbd>V</kbd></div><p>Viewed marks are saved locally. After a push, unchanged files stay viewed. Select Updated to review files that changed.</p>':'')+
      '</div>'+control('refresh','<span>Refresh</span>','refresh-cw')+
      '<button data-rv="close" title="Close (Esc)" aria-label="Close review">'+icon('x')+'</button></div>'+
      '<div class="rv-notice" role="alert" hidden></div><div class="rv-outside" role="status" hidden></div><span class="rv-announcement" role="status"></span><div class="rv-layout">'+
      '<div class="rv-side">'+(view==='pulls'?'<button type="button" data-rv="queue" class="rv-queue-toggle" aria-expanded="true" aria-controls="review-queue">'+icon('panel-left')+'<span>Pull requests</span>'+icon('chevron-right','small')+'</button>':'')+
      '<div class="rv-filters"></div><div class="rv-list" id="review-queue" aria-label="Review queue"></div>'+
      '<div class="rv-footer"></div></div><div class="rv-work"></div></div>'
    detachCommitPane=view==='commits'?attachCommitPane(find('.rv-layout')):null
    nav.show(find('.rv-top'),view)
    if(obsolete)outdated()
  }
  function filters(){
    const sources=config.repositories
    const choices=sources.length>1?['',...sources]:sources
    const selector='<select aria-label="Repository" id="rv-repo">'+choices.map(s=>
      '<option value="'+esc(s)+'" '+(repo===s?'selected':'')+'>'+esc(s||'All repositories')+'</option>').join('')+'</select>'
    const field=(id,label,val,extras='')=>'<input id="rv-'+id+'" type="search" aria-label="'+label+'" placeholder="'+label+'" value="'+esc(val)+'" '+extras+'>'
    const inputs=(placeholder,q,a)=>'<div class="rv-fields">'+field('query',placeholder,q,'maxlength="200"')+
      field('author','Author',a,'list="rv-authors" maxlength="100"')+'</div><datalist id="rv-authors"></datalist>'
    find('.rv-filters').innerHTML=view==='commits'?
      '<div class="rv-toggle">'+control('all-history','All commits')+control('file-history','This file')+'</div>'+
      '<div class="rv-scope" title="'+esc(path)+'">'+icon(path?'git-commit-horizontal':'git-branch')+esc(path?base(path):getStatus().stats.branch)+'</div>'+
      inputs('Search commits',commitQuery,commitAuthor):
      !sources.length?'':selector+
      '<div class="rv-toggle">'+['all','open','merged','closed'].map(s=>control(s,states[s])).join('')+'</div>'+
      inputs('Search PRs or #',query,author)+
      (config.demo||config.offline?'':'<button class="rv-requested" data-rv="requested" aria-pressed="'+requestedByMe+
        '" title="Filter by review requests for the current GitHub account">'+icon('check-check')+'Review requested from me</button>')
    markFilters()
    if(view==='pulls'&&sources.length){
      find('#rv-repo').onchange=e=>{
        if(!proceed()){e.target.value=repo;return}
        repo=e.target.value;authors.clear();author='';filters();load()
      }
    }
    const authorField=find('#rv-author')
    if(view==='pulls'&&authorField){
      authorField.title='Choose a suggestion or press Enter to apply a GitHub login'
      authorField.setAttribute('enterkeyhint','search')
    }
    function apply(confirmAuthor){
      clearTimeout(timer)
      readFilters(confirmAuthor)
      void load({filtering:true})
    }
    for(const input of many('.rv-fields input')){
      const login=view==='pulls'&&input===authorField
      input.oninput=e=>{
        clearTimeout(timer)
        if(login){
          const value=input.value.trim().replace(/^@/,'')
          // Typing only narrows the native suggestions. Enter also allows
          // logins which haven't appeared in the loaded queue yet.
          if(!value||authors.has(value)&&(!e.inputType||e.inputType==='insertReplacementText'))apply(true)
        }else timer=setTimeout(()=>apply(false),450)
      }
      input.onkeydown=e=>{
        if(login&&e.key==='Escape'&&input.value!==author){
          e.preventDefault()
          input.value=author
        }else if(e.key==='Enter'&&!e.isComposing){e.preventDefault();apply(login)}
      }
    }
  }
  function readFilters(confirmAuthor=false){
    if(!find('#rv-author'))return
    if(view==='commits'){
      commitAuthor=find('#rv-author').value.trim()
      commitQuery=find('#rv-query').value.trim()
      return
    }
    if(confirmAuthor)author=find('#rv-author').value.trim().replace(/^@/,'')
    query=find('#rv-query').value.trim()
  }
  function markOutside(){
    const banner=find('.rv-outside')
    if(view==='commits'){
      banner.hidden=!selected?.sha||rows.some(selectedRow)
      const filtered=commitAuthor||commitQuery
      banner.innerHTML=banner.hidden?'':'Commit '+esc(short(selected.sha))+
        (filtered?' is outside the loaded results.'+control('reset','Clear filters'):' is outside the loaded history.')
      return
    }
    banner.hidden=!(selected?.number&&(author||query||state!=='all'||requestedByMe)&&!rows.some(selectedRow))
    banner.innerHTML=banner.hidden?'':'PR #'+Number(selected.number)+' is outside this filtered list.'+control('reset','Clear filters')
  }
  function markFilters(){
    const current=view==='pulls'?state:path?'file-history':'all-history'
    for(const b of many('.rv-toggle button')){
      b.classList.toggle('rv-active',b.dataset.rv===current)
      b.setAttribute('aria-pressed',b.dataset.rv===current)
    }
  }
  function rowKey(r){return r.number?r.repo+'#'+r.number:r.fullSha||r.sha}
  const diffPreferences=createDiffPreferences()
  function showFileHistory(path,pull,previousPath,preferred,fromCode=false){
    return openFileHistory({path,pull,previousPath,preferred,fromCode,request,icon,esc,status:getStatus(),
      viewMode:diffPreferences('file-history'),
      openCommit:v=>open('commits',{id:v.sha,preferred:v.path}),
      openPull:v=>open('pulls',{blame:v.sha,preferred:v.path,pullOnly:true})})
  }
  function selectedRow(r){return selected&&(rowKey(selected)===rowKey(r)||!r.number&&!r.fullSha&&selected.sha?.startsWith(r.sha))}
  function list(){
    const current=find('.rv-list')
    const top=current.scrollTop
    const rails=view==='commits'&&commitGraph(rows)
    const scope=find('.rv-scope')
    if(scope){
      scope.querySelector('.cl-scope')?.remove()
      const reason=rails?'Graph':path||commitQuery||commitAuthor?'Filtered list':'List'
      scope.insertAdjacentHTML('beforeend','<small class="cl-scope" title="'+
        (rails?'Direct parents · hollow nodes are merges':reason==='Filtered list'?'Clear filters and switch to All commits to see the graph':'Commit list')+'">'+reason+'</small>')
    }
    current.innerHTML=rows.map((row,i)=>{
      const title=row.number?row.title:row.message
      const line=row.number?chip(row)+'<span class="rv-queue-number">#'+row.number+'</span>'+(!repo?'<span class="clip">'+esc(row.repo)+'</span>':''):
        (rails?'':icon('git-commit-horizontal'))+'<code>'+esc(row.sha)+'</code>'+
        (row.boundary?'<span>Shallow</span>':row.parents?.length>1?'<span>Merge</span>':'')
      const hint=row.number?'#'+row.number+' '+title+' · '+(row.author||'Unknown')+' · '+row.repo:title
      const attrs=row.number?'':' data-commit-id="'+esc(rowKey(row))+'"'
      const description=row.number?hint:hint+(row.boundary?' · Local history ends here':row.parents?.length?' · Parents '+row.parents.map(short).join(', '):'')
      return '<button class="rv-row '+(selectedRow(row)?'rv-current':'')+'"'+attrs+' data-row="'+i+'" title="'+esc(description)+'" aria-label="'+esc(description)+'">'+
        (rails?rails[i]:'')+
        '<div>'+line+'<time>'+date(row.date)+'</time></div><strong>'+esc(title||'(no subject)')+'</strong>'+
        '<small><span class="clip">'+avatar(row.author,row.avatarId)+esc(row.author||'Unknown author')+'</span>'+
        '<span class="rv-index" hidden></span></small></button>'
    }).join('')
    current.scrollTop=top
    addSkipLink()
    updateBadges()
  }
  function clearDetail(message='Select a review to see its changes.'){
    compactQueue(false)
    leaveDetail()
    selected=details=null;focused=-1
    markOutside()
    diffView=null
    history.replaceState(null,'',location.pathname+location.search+lastHash)
    find('.rv-work').innerHTML=note(message)
    root.classList.remove('rv-chosen')
  }
  async function load({append=false,refresh=false,initial,quiet=false,restoring=false,filtering=false}={}){
    const serial=++generation
    listRead?.abort()
    listRead=new AbortController()
    const signal=listRead.signal
    loadingList=true
    const queue=find('.rv-list'),footer=find('.rv-footer'),notice=find('.rv-notice')
    const keepLog=view==='commits'&&(refresh||filtering||append)
    let position=initial?.log
    if(keepLog){
      position=logPosition()
      if(filtering&&!append){
        if(commitAuthor||commitQuery){
          unfilteredLog??=position
          position={...position,depth:50}
        }else if(unfilteredLog){position=unfilteredLog;unfilteredLog=null}
      }
      queue.setAttribute('aria-busy','true')
    }
    if(!append&&!quiet&&!keepLog){
      if(!filtering)clearDetail(view==='pulls'?'Choose a pull request to review.':'Choose a commit to see its diff.')
      rows=[];queue.innerHTML=loading(view==='pulls'?'Loading pull requests…':'Loading commits…')
    }
    if(!quiet)footer.replaceChildren()
    if(!obsolete&&!quiet&&!filtering)notice.hidden=true
    const page=append?Number(footer.dataset.next||2):1
    let more=false,source='',total=0,warnings=[]
    try{
      if(view==='commits'){
        const batch=append?[...rows]:[]
        // A new head can push the anchor onto the next page. Only read
        // beyond the previous depth when the anchor hasn't appeared yet.
        const depth=position?.depth||50
        do{
          const data=await request('history',{offset:batch.length,q:commitQuery,author:commitAuthor,...(path?{path}:{})},null,signal)
          if(serial!==generation)return
          batch.push(...data)
          for(const row of data)commitAuthors.add(row.author)
          more=data.length===50
        }while(more&&!append&&(batch.length<depth||initial?.log&&batch.length<depth+50&&
          position.anchors.length&&!batch.some(row=>rowKey(row)===position.anchors[0].sha)))
        rows=batch
        source='git-history'
      }else{
        const repos=repo?[repo]:config.repositories
        if(!repos.length){
          queue.innerHTML=note(config.offline?'GitHub is disabled by --offline.':'No GitHub origin. Start CodeAtlas with --review-repo owner/name to add a repository.')
          return
        }
        const results=await Promise.allSettled(repos.map(name=>request('pulls',{repo:name,state,q:query,author,page,refresh,
          ...(requestedByMe?{requested:true}:{})},null,signal)))
        if(serial!==generation)return
        const pageRows=[]
        for(const [idx,res] of results.entries()){
          if(res.status==='rejected'){warnings.push(repos[idx]+' · '+res.reason.message);continue}
          const {list:batch,source:via,repository,auth}=res.value
          if((quiet||filtering)&&details?.pull&&selected?.source==='github'&&selected.repo===repository&&
            Object.hasOwn(res.value,'accountId')&&res.value.accountId!==details.accountId){
            if(dirty())accountChanged(details)
            else void refreshPull()
            return
          }
          if(res.value.limited)warnings.push(repository+' · Showing up to 300 Git refs, prioritizing open PRs.')
          if(!source||via==='git')source=via
          if(auth==='anonymous')warnings.push('Public GitHub access'+(repository===config.origin?' · '+githubSetup:' · '+repository))
          for(const person of batch.authors)authors.add(person)
          pageRows.push(...batch.items.map(r=>({...r,repo:repository,source:via,accountId:res.value.accountId})))
          more||=batch.more
          total+=batch.total
        }
        if(quiet&&(!source||append))return
        if(quiet&&selected?.number&&details?.pull){
          const updated=pageRows.find(r=>rowKey(r)===rowKey(selected))
          if(updated&&(updated.date!==selected.date||updated.state!==selected.state||updated.title!==selected.title)){
            if(!refresh&&updated.source==='github'&&selected.source==='github'&&updated.date>selected.date){
              void refreshPull(true)
            }else if(!refresh){
              notice.hidden=false
              notice.textContent='This PR has changed. Refresh to load the latest diff and comments.'
            }
          }
        }
        if(quiet&&dirty())return
        if(!append)rows=[]
        const known=new Set(rows.map(rowKey))
        rows.push(...pageRows.filter(r=>!known.has(rowKey(r))).sort((a,b)=>b.date.localeCompare(a.date)))
        // A merged PR opened from Blame can be much older than page one.
        if(quiet&&(selected?.fromBlame||restoring&&selected?.number)&&!rows.some(selectedRow))rows.unshift(selected)
        if(source==='git')warnings.unshift('Git refs · Read-only. Authors and titles come from commits. '+githubSetup)
        if(source==='demo')warnings.unshift('Demo reviews from local Starfall commits. No GitHub connection.')
      }
      const people=view==='commits'?commitAuthors:authors
      find('#rv-authors').innerHTML=[...people].sort().map(name=>'<option value="'+esc(name)+'"></option>').join('')
      list()
      if(!rows.length)queue.innerHTML=note(warnings.length&&!source?'Could not load the queue.':view==='commits'?'No matching commits.':'No matching pull requests.')+
        (source?control('reset','Clear filters'):'')
      if(more)queue.insertAdjacentHTML('beforeend',control('more','Load more'))
      if(position)restoreLog(queue,position.anchors)
      footer.dataset.next=String(page+1)
      footer.innerHTML='<strong>'+rows.length+(total>rows.length?' of '+total:'')+(view==='pulls'?' pull request':' commit')+(Math.max(total,rows.length)===1?'':'s')+'</strong>'+
        [...new Set(warnings)].map(w=>'<div>'+esc(w)+'</div>').join('')
      if(!restoring)find('.rv-live').textContent=view==='pulls'?'Checked '+new Date().toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'}):getStatus().sha.slice(0,8)
      markOutside()
      // Loading a large patch must not prevent paging through the history.
      if(view==='commits')loadingList=false
      if(quiet||append||filtering||keepLog&&details)return
      let choice
      if(initial?.id)choice=rows.find(c=>rowKey(c)?.startsWith(initial.id)||!c.fullSha&&initial.id.startsWith(c.sha))||{sha:initial.id}
      if(initial?.number){
        choice=rows.find(r=>r.number===initial.number&&r.repo===initial.repo)||
          {number:initial.number,repo:initial.repo,source:initial.source||'github'}
      }
      if(initial?.returnToRow){
        const saved=initial.returnToRow
        choice=rows.find(r=>r.number===saved.number&&r.repo===saved.repo)
        if(choice)initial.prCommit=saved.prCommit
      }
      if(initial?.preferred)preferred=initial.preferred
      if(choice?.number)compactQueue(true)
      if(choice||(!mobile()&&rows.length))await choose(choice||rows[0],initial?.anchor,null,initial?.prCommit)
      if(initial?.log&&serial===generation)restoreLog(queue,position.anchors)
    }catch(error){
      if(serial===generation&&!quiet){
        if(keepLog){notice.hidden=false;notice.textContent=error.message}
        else queue.innerHTML=note(error.message)+control('refresh','Retry')
      }
    }finally{if(serial===generation){loadingList=false;queue.removeAttribute('aria-busy')}}
  }
  function pullParams(row,head){
    return {repo:row.repo,number:row.number,source:row.source,head}
  }
  function showCommits(){
    const row=selected,head=details.pullHead||details.headSha
    pickPullCommit(root,{number:row.number,current:chosenCommit,esc,icon,
      load:(page,signal)=>request('pull/commits',{...pullParams(row,head),page},null,signal),
      choose:id=>choose(row,null,null,id,head)})
  }
  async function choose(row,requested,loaded,commit,knownHead){
    if(!row||!proceed())return
    leaveDetail()
    const id=detailId
    selected=row;details=null;focused=-1;anchor=null;diffView=null
    markOutside()
    chosenCommit=commit
    hideViewed=false
    onlyUpdated=false
    marks=null
    viewed=new Set()
    updated=new Set()
    commentFilter=''
    root.classList.add('rv-chosen')
    const work=find('.rv-work')
    if(!obsolete)find('.rv-notice').hidden=true
    const cached=loaded||commit?null:cache.get(row)
    const reading=!cached&&!loaded?readingChanges(work,{row,commit,icon,request,signal:detailRead.signal}):null
    listHighlight()
    try{
      const pull=()=>request('pull',{repo:row.repo,number:row.number,source:row.source,
        ...(reading?.progressId?{progressId:reading.progressId}:{})},null,detailRead.signal)
      let data
      try{
        if(commit){
          const head=knownHead||(await pull()).headSha
          if(id!==detailId)return
          data=await request('pull/commit',{...pullParams(row,head),id:commit},null,detailRead.signal)
          if(data.sha!==commit)throw Error('The commit changed. Reload this pull request.')
          data.pullHead=head
        }else data=loaded||cached?.data||(row.number?await pull():await request('commit',{id:rowKey(row)},null,detailRead.signal))
      }finally{reading?.stop()}
      if(id!==detailId)return
      let point
      if(row.number){
        const identity=[row.source,rowKey(row),data.reviewer||data.accountId||row.accountId]
        const scope=JSON.stringify([...identity,data.headSha||data.sha,data.pullHead,data.baseSha])
        const viewedScope=data.pull&&data.headSha?JSON.stringify(identity):undefined
        const [state,ids]=await Promise.all([workspace.load(scope,viewedScope),
          viewedScope&&reviewVersions(row.source,data).catch(()=>new Map())])
        if(id!==detailId)return
        if(ids){
          marks=reviewMarks({scope:identity,stats:getStatus().stats,head:data.headSha,ids,saved:state.viewed,workspace,
            warn:()=>{if(id===detailId)toast?.('Could not save viewed marks. They may be lost when you leave this review.')}})
          viewed=marks.viewed
          updated=marks.updated
        }
        masks=state.masks
        resumeScope=row.source==='demo'||config.demo?null:scope
        point=state.point
      }
      details=data
      if(row.number&&row.source!=='demo'&&!config.demo&&(data.headSha||data.pullHead)){
        questions=privateReview({row,data,request,changed(){
          if(id!==detailId||!active()||details!==data)return
          renderFiles()
          if(stream)stream.each((view,i)=>view.updateComments(commentsForFile(i)))
          else diffView?.updateComments(commentsForFile(focused))
        }})
      }
      if(cached)checking=data
      if(row.source==='demo'&&!commit)data.comments=demoNotes()
      draftScope=data.pull?{repo:row.repo,number:row.number,head:data.headSha,
        accountId:row.source==='demo'?'demo':draftAccount(data,getStatus().stats.serverId)}:null
      fileQuery=''
      if(!row.number)selected={...row,sha:data.sha}
      else if(!commit)selected={...row,...data.pull,accountId:data.accountId}
      if(!cached&&!commit)cache.save(selected,data)
      if(row.number&&!preferred&&!requested){
        if(point)try{if(!localStorage.getItem('atlas.reviewFlow'))continuous=point.continuous}catch{}
        const key=positionKey()
        preferred=positions.last(key)||''
        if(!preferred&&point&&data.files.some(f=>f.path===point.path)){
          preferred=point.path
          if(continuous===point.continuous)positions.save(key,point.path,{scrollTop:point.top,scrollLeft:point.left},
            {file:point.folded,hunks:point.hunks,full:point.full,anchor:point})
        }
      }
      // The user may have scrolled the log while Git read the commit.
      listHighlight(!!row.number)
      updateBadges()
      const p=data.pull
      const [title,...rest]=p?[p.title]:data.message.split('\n')
      const description=(p?data.body:rest.join('\n')).trim()
      const head=row.number?(p?chip(p):'')+'<span class="rv-number">#'+row.number+'</span>':'<code>'+esc(short(data.sha))+'</code>'
      const scope=row.number&&(data.headSha||data.pullHead)?
        '<button type="button" data-rv="pr-commits" aria-haspopup="dialog" title="Browse individual commits">'+icon('git-commit-horizontal')+
        (commit?esc(short(commit)):'Commits')+icon('chevron-down','small')+'</button>'+
        (commit?control('all-changes','All changes'):''):''
      const by=avatar((p||data).author,(p||data).avatarId)+esc((p||data).author||'Unknown')+' · '+date((p||data).date)
      const branches=p?esc(data.head)+' → '+esc(data.base):'Parent '+esc(short(data.parent)||'—')
      const files=data.files
      const mapAvailable=assemblies&&getStatus().stats.unityMode&&localRevision()
      const showChanged=mapAvailable&&files.some(f=>f.status!=='removed'&&assemblyFile(f.path))
      const showParent=mapAvailable&&!row.number&&data.parent&&files.some(f=>
        (f.status==='removed'||f.previousPath)&&assemblyFile(f.previousPath||f.path))
      hierarchy=row.number?reviewFileTree(files,true):null
      flatOrder=row.number?reviewFileOrder(files):files.map((_,i)=>i)
      collapsedFolders.clear()
      filteredFolders.clear()
      const sum=k=>files.reduce((n,f)=>n+f[k],0)
      work.innerHTML='<div class="rv-summary"><div class="rv-summary-top">'+control('back','List','arrow-left')+head+scope+
        '<span class="rv-brief clip" title="'+branches+'">'+branches+'</span>'+
        '<span class="rv-by clip">'+by+'</span><div class="spacer"></div>'+
        (localRevision()&&localRevision()!==getStatus().sha?control('browse','Browse '+short(localRevision())):'')+
        (p&&row.source==='github'&&!commit&&p.state==='open'?'<button class="rv-submit-review" type="button" aria-haspopup="dialog">Review</button>':'')+
        (questions?'<div class="rv-agent-progress" hidden><span>Agent</span><button type="button" class="rv-private-pending" hidden></button><button type="button" class="rv-private-unread" hidden></button></div>':'')+
        control('copy','Copy link','link')+(p?link(p.url)+reviewAccount(row,data):'')+
        '<button type="button" data-rv="summary" aria-expanded="true" aria-controls="rv-description" title="Collapse description" aria-label="Collapse description"><span>Description</span>'+icon('chevron-down')+'</button></div>'+
        '<div id="rv-description"><h2>'+esc(title)+'</h2><div class="rv-branch">'+(p?esc(row.repo)+' · ':'')+branches+'</div>'+
        (description?'<details class="rv-body"><summary>Description</summary><div>'+esc(description)+'</div></details>':'')+
        (p?'<details class="rv-comments"><summary></summary><div class="rv-comment-list"></div></details>':'')+
        (marks?.reset?'<small class="rv-warn" role="status">Some viewed files could not be verified against this revision. They are marked unread.</small>':'')+
        (data.truncated?'<small class="rv-warn">Some files or patches are incomplete.</small>':'')+
        (p&&row.source==='demo'?'<div class="rv-demo">Demo · Use + on a line to try comments in this tab only.'+control('clear-notes','Clear demo comments')+'</div>':'')+
        (p&&row.source!=='demo'&&!data.canComment?'<small class="rv-warn">Read-only · '+esc(readOnlyReason(row,data))+'</small>':'')+
        '</div></div><div class="rv-trail" hidden></div><div class="rv-filterbar" hidden></div>'+
        '<div class="rv-filesbar">'+control('toggle-files',files.length>1?'<span class="rv-counter"></span>':files.length?'Files':'0 files','list-tree')+
        (files.length>1?control('prev','','arrow-up')+control('next','','arrow-down'):'')+
        (multi()?reviewFlowControls(icon):'')+
        '<span class="rv-green">+'+sum('additions')+'</span><span class="rv-red">−'+sum('deletions')+'</span>'+
        (showChanged?control('change-map','Changed assemblies','layers'):'')+
        (showParent?control('parent-map','Parent map','git-commit-horizontal'):'')+
        (p?'<button type="button" data-rv="drafts" hidden></button>':'')+
        '<div class="spacer"></div>'+(updated.size?control('updated','Updated'):'')+
        (p&&files.length>1?'<span class="rv-progress" role="status"></span>'+control('unread','Next unread'):'')+
        (p&&files.length?control('viewed','Mark viewed'):'')+'</div>'+
        '<div class="rv-main'+(files.length<=1?' rv-collapsed':'')+'"><div class="rv-files" id="rv-tree">'+
        (hierarchy?reviewLayoutControls(icon):'')+
        (p&&files.length>1?'<div class="rv-file-options"><button data-rv="hide-viewed" aria-pressed="false">Hide viewed</button>'+
          '<select aria-label="Filter files by discussion" class="rv-discussions"><option value="">All files</option><option value="any">With comments</option>'+
          '<option value="github">GitHub</option>'+(questions?'<option value="agent">Agent</option>':'')+'</select></div>':'')+
        (files.length>4?'<input id="rv-findfile" type="search" placeholder="Filter files" aria-label="Filter changed files">':'')+
        '<div class="rv-filelist" role="group" aria-label="Files · arrows to navigate, Enter to open, V to mark viewed"></div></div><div class="rv-diff"></div></div>'
      reviewDecision(work.querySelector('.rv-submit-review'),row,data,input=>{
        if(checking===data||details!==data||obsolete||blockedAccount===data||stale===data||!active())
          throw Error('Refresh this pull request before submitting your review.')
        return request('pull/review',{repo:row.repo,number:row.number},input)
      },async()=>{
        await questions?.ready
        if(data!==details)throw Error('Review changed')
        return {remaining:files.length-viewed.size,drafts:reviewDrafts(draftScope).filter(d=>d.head===data.headSha).length,
          pending:questions?.available?questions.comments.filter(c=>c.pending).length:null}
      })
      const discussions=find('.rv-discussions')
      if(discussions)discussions.onchange=()=>{
        if(!stream&&!proceed()){discussions.value=commentFilter;return}
        setFilters(find('#rv-findfile')?.value||'',hideViewed,discussions.value)
        renderFiles()
        if(!stream&&matches.length&&focused>=0&&!matchesFilter(focused))void showFile(matches[0])
      }
      const search=find('#rv-findfile')
      if(search){
        search.oninput=()=>{
          outside=-1
          unreadEnd=false
          fileQuery=search.value.trim().toLowerCase()
          filteredFolders.clear()
          renderFiles()
          find('.rv-filelist').scrollTop=0
        }
        search.onkeydown=e=>{
          if(e.key==='Enter'){
            const first=find('[data-rvfile]')
            if(first)void showFile(+first.dataset.rvfile)
          }
        }
      }
      const tree=find('[data-rv="toggle-files"]')
      tree.disabled=!files.length
      tree.setAttribute('aria-controls','rv-tree')
      syncTree()
      if(files.length>1){
        find('[data-rv="prev"]').title='Previous file (K)'
        find('[data-rv="next"]').title='Next file (J)'
      }
      renderFiles()
      syncFlow()
      let chosen=files.findIndex(f=>f.path===(preferred||path)||f.previousPath&&(f.previousPath===(preferred||path)))
      if(chosen<0&&draftScope&&!preferred){
        const recent=reviewDrafts(draftScope).find(d=>d.head===data.headSha)
        if(recent)chosen=files.findIndex(f=>f.path===recent.path)
      }
      if(chosen<0&&multi()&&continuous)chosen=fileOrder[0]
      if(chosen<0)chosen=fileOrder.find(i=>files[i].path.endsWith('.cs')&&!viewed.has(files[i].path))??-1
      if(chosen<0)chosen=fileOrder.find(i=>!viewed.has(files[i].path))??fileOrder[0]??-1
      const matching=files[chosen]?.path===preferred&&(!requested?.head||requested.head===(data.headSha||data.sha))
      if(requested&&!matching){
        const notice=find('.rv-notice')
        notice.hidden=false
        notice.textContent='The linked diff has changed. Showing the current revision without a line selection.'
      }
      preferred=''
      if(files.length)await showFile(Math.max(0,chosen),matching?requested:null,null,{restore:true})
      else{
        find('.rv-diff').innerHTML=note(data.boundary
          ?'Local history ends here. Fetch earlier commits to compare this change.'
          :data.truncated?description||'Files unavailable.':'No files changed.')
        setLink()
      }
      if(id===detailId&&cached)void refreshPull(true,true)
    }catch(error){if(id===detailId)work.innerHTML=note(error.message)+(commit?control('all-changes','All changes'):'')+
      control('back','Back to list')+control('retry','Retry')}
  }
  function listHighlight(reveal=true){
    for(const b of many('[data-row]'))b.classList.toggle('rv-current',!!selectedRow(rows[b.dataset.row]))
    addSkipLink()
    if(reveal)find('.rv-row.rv-current')?.scrollIntoView({block:'nearest'})
  }
  function addSkipLink(){
    find('[data-rv="skip"]')?.remove()
    find('.rv-row.rv-current')?.insertAdjacentHTML('afterend',control('skip','Skip to changes','arrow-right'))
  }
  function compactQueue(value){
    const button=find('[data-rv="queue"]')
    if(!button)return
    find('.rv-layout').classList.toggle('rv-rail',value)
    button.setAttribute('aria-expanded',!value)
    button.title=value?'Expand pull request list':'Collapse pull request list'
    button.setAttribute('aria-label',button.title)
    find('.rv-row.rv-current')?.scrollIntoView({block:'nearest'})
  }
  function commentRow(c,i){
    const matched=commentFiles.has(c)
    const row=document.createElement(matched?'button':'article')
    const location=esc(c.path||'File unavailable')+(c.fileLevel?' · File comment':
      c.outdated||!c.line?' <span class="rd-outdated">Outdated</span>'+(c.originalLine?' · Line '+esc(c.originalLine):''):' · Line '+esc(c.line))
    const author=avatar(c.author,c.avatarId)+esc(c.author||'GitHub user')
    row.innerHTML='<strong>'+location+'</strong><small>'+author+' · </small>'
    const body=renderCommentBody(c.body,matched?null:commentLocations())
    if(matched){
      row.type='button'
      row.dataset.rvcomment=i
      row.lastElementChild.append(commentPreview(body))
    }else{
      row.className='rv-comment-unmatched'
      row.tabIndex=-1
      row.dataset.commentIndex=i
      row.lastElementChild.append('File outside this diff')
      row.append(body)
      if(c.private&&c.unread){
        const read=document.createElement('button')
        read.type='button'
        read.className='rd-agent-unread'
        read.textContent='Mark read'
        read.onclick=()=>questions.read(c).catch(()=>{read.textContent='Retry mark read'})
        row.append(read)
      }
      row.insertAdjacentHTML('beforeend',link(c.url))
    }
    return row
  }
  function renderCommentList(comments){
    const list=find('.rv-comments')
    // File filters also call renderFiles. Only parse the overview when opened or updated.
    if(!list||list.comments===comments&&list.commentCount===comments.length)return
    list.comments=comments
    list.commentCount=comments.length
    list.hidden=!comments.length
    list.querySelector('summary').textContent=comments.length+' inline '+(comments.length===1?'comment':'comments')
    function populate(){
      if(!list.open)return
      list.ontoggle=null
      list.querySelector('.rv-comment-list').replaceChildren(...comments.map(commentRow))
    }
    if(list.open)populate()
    else list.ontoggle=populate
  }
  function renderFiles(){
    const pathIndices=new Map()
    details.files.forEach((file,index)=>{if(file.previousPath)pathIndices.set(file.previousPath,index)})
    details.files.forEach((file,index)=>pathIndices.set(file.path,index))
    const counts=new Map()
    const comments=questions?.comments.length?[...(details.comments||[]),...questions.comments]:details.comments||[]
    commentFiles=new Map()
    commentKinds=new Map()
    for(const comment of comments){
      const index=pathIndices.get(comment.path)
      if(index==null)continue
      commentFiles.set(comment,index)
      commentKinds.set(index,(commentKinds.get(index)||0)|(comment.private?2:1))
      counts.set(index,(counts.get(index)||0)+1)
    }
    renderCommentList(comments)
    const progress=find('.rv-agent-progress')
    if(progress){
      progress.hidden=true
      for(const kind of ['pending','unread']){
        const button=progress.querySelector('.rv-private-'+kind)
        const queue=questions.comments.filter(c=>c[kind])
        button.hidden=!queue.length
        if(!queue.length)continue
        progress.hidden=false
        button.textContent=queue.length+' '+kind
        button.title=kind==='pending'?'Next unanswered question':'Next unread answer'
        button.onclick=async()=>{
          const index=queue.findIndex(c=>c.id===button.dataset.last)
          const next=queue[(index+1)%queue.length]
          button.dataset.last=next.id
          if(commentFiles.has(next))await findComment(next)
          else{
            const list=find('.rv-comments')
            if(!list)return
            compactSummary(false)
            list.open=true
            list.ontoggle?.()
            list.querySelector('[data-comment-index="'+comments.indexOf(next)+'"]')?.focus()
          }
        }
      }
    }
    const tree=treeMode()
    fileOrder=tree?hierarchy.order:flatOrder
    matches=fileOrder.filter(matchesFilter)
    find('.rv-files').classList.toggle('rv-tree-mode',tree)
    for(const button of many('[data-layout]'))button.setAttribute('aria-pressed',button.dataset.layout===layout.mode)
    function renderFile(i,depth=0){
      const f=details.files[i]
      if(!matchesFilter(i)&&i!==outside)return ''
      const label=base(f.path)
      const check=details.pull?'<button type="button" class="rv-check" data-viewed="'+i+'" aria-label="Viewed '+esc(f.path)+'">'+icon('check','small')+'</button>':''
      return '<div class="rv-file-row" style="--depth:'+depth+'"><button data-rvfile="'+i+'" title="'+esc(f.path)+'"><span class="rv-mark rv-'+esc(f.status)+'">'+esc(f.status[0].toUpperCase())+
        '</span><div><strong>'+esc(label)+'</strong>'+(tree?'':'<small>'+esc(f.path.slice(0,-label.length))+'</small>')+'</div>'+
        (updated.has(f.path)?'<span class="rv-updated" title="Updated since viewed">Updated</span>':'')+
        (counts.has(i)?'<b title="'+counts.get(i)+' inline comments">'+counts.get(i)+'</b>':'')+'</button>'+check+'</div>'
    }
    const html=tree?renderFileTree(hierarchy.tree,renderFile,closedFolders(),icon,esc):
      flatOrder.map(i=>renderFile(i)).join('')
    find('.rv-filelist').innerHTML=html||note(hideViewed&&viewed.size===details.files.length?'All files viewed.':'No matching files.')
    keyboard.sync(true)
    folderControl()
    const clear=find('[data-rv="clear-notes"]')
    if(clear)clear.hidden=!details.comments.length
    syncStream()
    markFile()
  }
  function folderControl(){
    const button=find('[data-rv="folders"]')
    if(!button)return
    button.hidden=!find('[data-rvdir]')
    if(button.hidden)return
    const expanded=!!find('.rv-filelist > [data-rvdir][aria-expanded="true"]')
    button.dataset.expand=String(!expanded)
    button.title=expanded?'Collapse all folders':'Expand all folders'
    button.setAttribute('aria-label',button.title)
    button.innerHTML=icon(expanded?'chevrons-down-up':'chevrons-up-down')
  }
  function setFolder(button,open){
    const id=+button.dataset.rvdir
    if(open)closedFolders().delete(id)
    else closedFolders().add(id)
    button.setAttribute('aria-expanded',open)
    button.nextElementSibling.hidden=!open
  }
  function revealFile(){
    const file=find('[data-rvfile="'+focused+'"]')
    if(!file)return
    let expanded=false
    for(let folder=file.closest('.rv-folder');folder;folder=folder.parentElement.closest('.rv-folder')){
      if(!folder.hidden)continue
      setFolder(folder.previousElementSibling,true)
      expanded=true
    }
    if(expanded)folderControl()
    file.scrollIntoView({block:'nearest'})
  }
  function commentsForFile(index){
    return [...commentFiles.keys()].filter(comment=>commentFiles.get(comment)===index)
  }
  async function findComment(comment){
    const data=details
    const index=commentFiles.get(comment)
    if(index==null)return
    if(index!==focused||!diffView)await showFile(index)
    if(details===data&&index===focused)diffView?.revealComment(comment)
  }
  function markDrafts(){
    const button=find('[data-rv="drafts"]')
    if(!button)return
    const drafts=blockedAccount===details?[]:reviewDrafts(draftScope)
    const paths=new Set(drafts.map(d=>d.path))
    const older=drafts.some(d=>d.head!==draftScope.head)
    const warning=find('.rv-draft-warning')
    if(!older)warning?.remove()
    else if(!warning)find('#rv-description')?.insertAdjacentHTML('beforeend',
      '<small class="rv-warn rv-draft-warning" role="status">This PR has older drafts. Open Drafts and check the original lines before copying your text.</small>')
    button.hidden=!drafts.length
    button.innerHTML='✎ <span>Drafts</span> '+drafts.length+(older?' !':'')
    button.title=older?'Drafts from an older revision. Check line positions manually.':'Drafts saved in this tab'
    button.setAttribute('aria-label',button.title+' ('+drafts.length+')')
    for(const file of many('[data-rvfile]')){
      const marker=file.querySelector('.rd-draft-mark')
      if(!paths.has(details.files[+file.dataset.rvfile].path))marker?.remove()
      else if(!marker)file.insertAdjacentHTML('beforeend','<span class="rd-draft-mark" title="Draft saved in this tab" aria-label="Saved draft">✎</span>')
    }
  }
  function showDrafts(){
    const drafts=reviewDrafts(draftScope)
    const dialog=document.createElement('dialog')
    dialog.className='rd-drafts'
    dialog.setAttribute('aria-label','Drafts in this tab')
    dialog.innerHTML='<div class="bar"><strong>Drafts in this tab · #'+selected.number+'</strong><div class="spacer"></div><button>Close</button></div>'+
      drafts.map((draft,i)=>{
        const {target,path,head,body}=draft
        const previous=head!==draftScope.head
        const line=target.line?(target.side==='LEFT'?'−':'+')+target.line:'File'
        const location=esc(path)+' · '+line+(target.commentId?' · Reply #'+target.commentId:'')+' · '+esc(short(head))
        return '<article><strong>'+location+'</strong>'+
          (previous?'<p class="rv-warn">Older revision. Check the line in the current diff and copy your text to a new comment manually.</p>':'')+
          (target.text?'<code>'+esc(target.text)+'</code>':'')+
          '<p class="rd-draft-text">'+esc(body)+'</p><div class="bar">'+
          (!previous&&details.files.some(f=>f.path===path)?'<button data-resume="'+i+'">Resume draft</button>':'')+
          '<button data-copy="'+i+'">Copy text</button><button data-discard="'+i+'">Discard draft</button></div></article>'
      }).join('')+'<div class="rd-error" role="alert"></div>'
    dialog.querySelector('button').onclick=()=>dialog.close()
    dialog.onclose=()=>dialog.remove()
    dialog.onkeydown=event=>event.stopPropagation()
    dialog.onclick=async event=>{
      event.stopPropagation()
      const button=event.target.closest('button')
      if(!button)return
      const {resume,copy,discard}=button.dataset
      const draft=drafts[resume??copy??discard]
      if(!draft)return
      if(copy!=null){
        try{await navigator.clipboard.writeText(draft.body);button.textContent='Copied'}
        catch{
          getSelection().selectAllChildren(button.closest('article').querySelector('.rd-draft-text'))
          button.textContent='Press Ctrl+C'
        }
      }else if(discard!=null){
        const store=githubDrafts({...draftScope,head:draft.head,path:draft.path})
        if(!store.save(draft.target,'')){
          dialog.querySelector('.rd-error').textContent='Could not discard the draft. '+store.error
          return
        }
        dialog.close()
        markDrafts()
        if(draft.head===draftScope.head&&draft.path===details.files[focused]?.path)void showFile(focused,anchor,null,{reload:true})
      }else{
        dialog.close()
        const index=details.files.findIndex(f=>f.path===draft.path)
        await showFile(index,draft.target,{...draft.target,commentId:draft.target.commentId||0})
        if(index===focused&&diffView&&!find('.rd-input')){
          const notice=find('.rv-notice')
          notice.hidden=false
          notice.textContent='This line is unavailable. Open Drafts to compare and copy your text manually.'
        }
      }
    }
    find('.rv-work').append(dialog)
    dialog.showModal()
  }
  function markFile(moving=false){
    if(!moving)markDrafts()
    const oldTree=find('.rv-filelist .sd-tree')
    const currentFile=find('[data-rvfile="'+focused+'"]')
    if(oldTree!==diffView?.tree){
      oldTree?.remove()
      if(diffView?.tree && currentFile)currentFile.parentElement.after(diffView.tree)
    }
    const buttons=moving?many('[data-rvfile].rv-current,[data-rvfile="'+focused+'"]'):many('[data-rvfile]')
    for(const el of buttons){
      const active=+el.dataset.rvfile===focused
      el.classList.toggle('rv-current',active)
      if(active)el.setAttribute('aria-current','true')
      else el.removeAttribute('aria-current')
      if(moving)continue
      const path=details.files[+el.dataset.rvfile].path
      const read=viewed.has(path)
      el.classList.toggle('rv-read',read)
      const check=el.nextElementSibling
      if(check){
        check.setAttribute('aria-pressed',read)
        check.title=read?'Mark unread':'Mark viewed'
        el.setAttribute('aria-label',path+(read?', viewed':updated.has(path)?', updated since viewed':', unread'))
      }
    }
    keyboard.sync()
    renderTrail()
    renderFilter()
    const changed=find('[data-rv="updated"]')
    if(changed){
      if(!updated.size)changed.remove()
      else{
        changed.textContent='Updated · '+updated.size
        changed.title='Show files updated since viewed'
        changed.setAttribute('aria-pressed',onlyUpdated)
      }
    }
    const toggle=find('[data-rv="viewed"]')
    if(toggle){
      const checked=viewed.has(details.files[focused]?.path)
      toggle.disabled=focused<0
      toggle.setAttribute('aria-pressed',checked)
      toggle.textContent=checked?'✓ Viewed':'Mark viewed'
      toggle.title=(checked?'Mark unread':'Mark viewed')+' (V) · Saved locally for this file version'
      if(details.files.length>1){
        find('.rv-progress').textContent=viewed.size+' of '+details.files.length+' viewed'
        find('[data-rv="unread"]').disabled=!matches.length||!details.files.some((f,i)=>i!==focused&&!viewed.has(f.path))
      }
    }
    if(details.files.length<2)return
    find('[data-rv="prev"]').disabled=stepFile(-1)<0
    find('[data-rv="next"]').disabled=stepFile(1)<0
    const number=matches.indexOf(focused)+1
    find('.rv-counter').textContent=fileQuery||hideViewed||onlyUpdated||commentFilter?
      (number?number+' / '+matches.length+' matching':matches.length+' of '+details.files.length+' files'):
      focused<0?details.files.length+' files':'File '+number+' of '+details.files.length
  }
  function matchesFilter(i){
    const path=details.files[i].path
    const mask=commentFilter==='agent'?2:commentFilter==='github'?1:3
    return (!commentFilter||(commentKinds.get(i)&mask))&&(!hideViewed||!viewed.has(path))&&
      (!onlyUpdated||updated.has(path))&&(!fileQuery||path.toLowerCase().includes(fileQuery))
  }
  function renderFilter(){
    const bar=find('.rv-filterbar')
    bar.hidden=!fileQuery&&!hideViewed&&!onlyUpdated&&!commentFilter
    const diff=find('.rv-diff')
    const empty=!matches.length&&details.files.length>0&&!dirty()&&outside<0
    diff.classList.toggle('rv-no-match',empty&&!stream)
    if(bar.hidden)return
    const input=find('#rv-findfile')
    const extra=focused>=0&&!matchesFilter(focused)
    bar.innerHTML=(fileQuery?control('clear-query','<span class="clip">'+esc(input.value.trim())+'</span> ×'):'')+
      (commentFilter?control('clear-discussions',esc(find('.rv-discussions').selectedOptions[0].textContent)+' ×'):'')+
      (hideViewed?control('show-viewed','Unviewed only ×'):'')+
      (onlyUpdated?control('clear-updated','Updated only ×'):'')+
      (unreadEnd?'No more unread matches '+control('unread-all','Continue in all files'):
        empty?(hideViewed&&viewed.size===details.files.length?'All files viewed. ':'No matching files. ')+
          control('clear-filters',hideViewed&&!fileQuery&&!commentFilter?'Show viewed':'Clear filters'):
        extra?'<span>Current file outside filter</span>'+control('clear-filters','Show all files'):'')
    const clear=find('[data-rv="clear-query"]')
    if(clear)clear.title='Remove file filter · '+input.value.trim()
  }
  function setFilters(query,hide,discussion=commentFilter,changed=onlyUpdated){
    commentFilter=discussion
    const select=find('.rv-discussions')
    if(select)select.value=discussion
    const input=find('#rv-findfile')
    if(input)input.value=query
    fileQuery=query.trim().toLowerCase()
    filteredFolders.clear()
    hideViewed=hide
    onlyUpdated=changed&&updated.size>0
    const button=find('[data-rv="hide-viewed"]')
    if(button){
      button.setAttribute('aria-pressed',hide)
      button.textContent=hide?'Show all files':'Hide viewed'
    }
    outside=-1
    unreadEnd=false
  }
  function nextUnread(){
    const pos=fileOrder.indexOf(focused)
    for(let k=1;k<=fileOrder.length;k++){
      const i=fileOrder[(pos+k)%fileOrder.length]
      if(i!==focused&&matchesFilter(i)&&!viewed.has(details.files[i].path))return showFile(i)
    }
    unreadEnd=true
    renderFilter()
    find('[data-rv="unread-all"]')?.focus()
  }
  function stepFile(direction){
    if(!details||focused<0)return -1
    for(let pos=fileOrder.indexOf(focused)+direction;pos>=0&&pos<fileOrder.length;pos+=direction){
      const i=fileOrder[pos]
      if(matchesFilter(i))return i
    }
    return -1
  }
  function syncTree(){
    const tree=find('[data-rv="toggle-files"]')
    if(!tree)return
    const classes=find('.rv-main').classList
    const expanded=filesOverlay.matches?classes.contains('rv-expanded'):!classes.contains('rv-collapsed')
    tree.setAttribute('aria-expanded',expanded)
    tree.title=expanded?'Hide changed files':'Show changed files'
  }
  filesOverlay.addEventListener('change',syncTree)
  function compactSummary(compact){
    const summary=find('.rv-summary')
    const toggle=find('[data-rv="summary"]')
    summary.classList.toggle('rv-compact',compact)
    toggle.setAttribute('aria-expanded',!compact)
    toggle.title=compact?'Show description':'Collapse description'
    toggle.setAttribute('aria-label',toggle.title)
    const body=find('.rv-body')
    if(!compact&&body)body.open=true
    summary.scrollTop=0
  }
  function syncFlow(){
    for(const b of many('[data-flow]'))b.setAttribute('aria-pressed',String((b.dataset.flow==='all')===continuous))
  }
  function adaptSplit(enabled,narrow){
    const main=find('.rv-main')
    if(!main)return
    if(!enabled){
      if(splitRestore==='queue')compactQueue(false)
      if(splitRestore==='files')main.classList.remove('rv-collapsed')
      splitRestore=null
    }else if(narrow){
      // Avoid turning a compact command into two unreadably narrow columns.
      if(!mobile()&&find('[data-rv="queue"]')?.getAttribute('aria-expanded')==='true'){
        compactQueue(true)
        splitRestore='queue'
      }else if(!filesOverlay.matches&&!main.classList.contains('rv-collapsed')){
        main.classList.add('rv-collapsed')
        splitRestore='files'
      }
    }
    syncTree()
  }
  // Only intentional jumps create entries. The trail belongs to this review
  // and is cleared on any change of PR, commit, account or head.
  function checkpoint(stack){
    const file=details.files[focused]
    if(!file)return
    savePosition()
    stack.push({index:focused,...anchor,query:find('#rv-findfile')?.value||'',hideViewed,commentFilter,onlyUpdated,
      saved:positions.get(positionKey(),file.path),flow:!!stream})
    if(stack.length>48)stack.shift()
  }
  function renderTrail(){
    const bar=find('.rv-trail')
    const button=(stack,name,glyph,label)=>{
      const point=stack.at(-1)
      if(!point)return ''
      const path=details.files[point.index].path
      const line=point.line?':'+point.line:''
      return '<button data-rv="'+name+'" title="'+label+' · '+esc(path)+line+'">'+
        (name==='trail-back'?icon(glyph,'small'):'')+'<span class="clip">'+esc(base(path))+line+'</span>'+
        (name==='trail-forward'?icon(glyph,'small'):'')+'</button>'
    }
    bar.hidden=!backSteps.length&&!forwardSteps.length
    bar.innerHTML=button(backSteps,'trail-back','arrow-left',shortcut('Alt+←'))+
      button(forwardSteps,'trail-forward','arrow-right',shortcut('Alt+→'))
  }
  function visit(index,line,side){
    if(!stream&&index!==focused&&!proceed())return
    if(index!==focused||line!==anchor?.line||side!==anchor?.side){
      checkpoint(backSteps)
      forwardSteps.length=0
      renderTrail()
    }
    if(index===focused)return diffView?.focusLine(line,side)
    return showFile(index,{line,side})
  }
  async function retrace(forward){
    const from=forward?forwardSteps:backSteps
    if(!from.length||obsolete||!stream&&!proceed())return
    checkpoint(forward?backSteps:forwardSteps)
    const point=from.pop()
    if(point.flow!==!!stream)point.saved=null
    setFilters(point.query,point.hideViewed,point.commentFilter,point.onlyUpdated)
    if(!matchesFilter(point.index))outside=point.index
    renderFiles()
    await showFile(point.index,point)
  }
  function syncStream(){
    if(!stream)return
    const drafts=new Set(many('[data-slot][data-dirty=true]').map(node=>+node.dataset.slot))
    stream.sync(fileOrder.filter(i=>matchesFilter(i)||i===outside||drafts.has(i)))
  }
  function useFile(i,view){
    if(i===focused&&view===diffView)return
    const changed=i!==focused
    if(changed){
      diffView?.closeFind?.()
      anchor=null
      unreadEnd=false
    }
    focused=i
    diffView=view
    markFile(true)
    if(changed){
      setLink()
      revealFile()
    }
  }
  async function showFile(i,position,focusDraft,{restore=false,reload=false}={}){
    if(!details?.files[i])return
    // A scroll jump keeps the current composer mounted. A replacement must
    // still pass the usual unsaved-draft check.
    if((!stream||reload||focusDraft)&&!proceed())return
    const peek=matchesFilter(i)?-1:i
    unreadEnd=false
    if(outside!==peek){
      outside=peek
      renderFiles()
    }
    if(filesOverlay.matches){
      find('.rv-main').classList.remove('rv-expanded')
      syncTree()
    }
    const dest=find('.rv-diff')
    if(multi()&&continuous){
      const saved=position?.saved||(restore&&!position&&positions.get(positionKey(),details.files[i].path))
      if(!stream){
        leaveFile()
        fileId++
        stream=reviewStream(dest,details.files,{render:renderFileDiff,activate:useFile,preload:!!selected.number,
          remember,
          compact:()=>compactSummary(true)})
        syncStream()
      }
      if(restore&&draftScope&&!focusDraft){
        const pending=reviewDrafts(draftScope).find(d=>d.head===draftScope.head&&d.path===details.files[i].path&&
          (!position||position.line===d.target.line&&position.side===d.target.side))
        if(pending)focusDraft=pending.target
      }
      await stream.jump(i,position,focusDraft,saved?.top||0,reload)
      if(focused===i&&stream&&!position&&!focusDraft&&saved){
        diffView?.restoreLine?.(saved.folds?.anchor)
        const scroll=dest.querySelector('[data-slot="'+i+'"] .rd-scroll')
        if(scroll)scroll.scrollLeft=saved.left
      }
      scheduleSave()
      return
    }
    leaveFile()
    fileId++
    diffView=null
    anchor=null
    focused=i;markFile();setLink()
    revealFile()
    const signal=fileRead.signal
    const view=await renderFileDiff(i,position,focusDraft,dest,signal)
    if(!signal.aborted){diffView=view;scheduleSave()}
  }
  async function readPatch(row,data,i,signal){
    const file=data.files[i], path=file.path
    if(file.patch||file.binary||row.source==='github')return file
    const patch=data.pullHead?await request('pull/commit/file',{...pullParams(row,data.pullHead),id:data.sha,path},null,signal):
      await request(row.number?'pull/file':'commit/file',row.number?
        {repo:row.repo,number:row.number,head:data.headSha,path}:{id:data.sha,path},null,signal)
    if(patch.path!==path)throw Error('Unexpected file in review.')
    return data.files[i]=patch
  }
  async function renderFileDiff(i,position,focusDraft,dest,signal,slot){
    const seq=fileId
    const row=selected, data=details
    const current=()=>active()&&!obsolete&&seq===fileId&&!signal.aborted&&dest.isConnected
    const activate=()=>{if(slot&&current())useFile(i,slot.view)}
    dest.innerHTML=loading('Loading diff…')
    try{
      const file=await readPatch(row,data,i,signal)
      if(!current())return
      const path=file.path
      const githubLink=await githubDiffLinks(config.demo?null:row.number?row.repo:config.origin,data,file)
      if(!current())return
      const revision=localRevision()
      const csharp=/\.cs$/i.test(path)
      const canOpen=revision&&!file.binary&&file.status!=='removed'&&
        (!csharp||revision!==getStatus().sha||getStatus().files.includes(path))
      const onOpen=canOpen?line=>{activate();return browse(line)}:null
      const feed=slot&&stream
      // Text loads first. The stream admits analysis for visible files and
      // a small window ahead of the user's scroll direction.
      async function readVisible(route,params,body){
        if(slot)await slot.ready
        signal.throwIfAborted()
        if(feed&&route==='status')return feed.status(()=>request(route,params,body,detailRead.signal))
        return request(route,params,body,signal)
      }
      async function jump(hit){
        activate()
        if(row.number){
          const index=data.files.findIndex(f=>f.path===hit.file)
          if(index>=0){
            // Local Git reviews load the patch lazily. Check it before
            // leaving the current file or clearing any active filters.
            const target=await readPatch(row,data,index,signal).catch(()=>null)
            if(!current()||details!==data||revision!==localRevision()||focused!==i)return
            if(target&&hasReviewLine(target,hit.line)){
              return visit(index,hit.line,'RIGHT')
            }
          }
        }
        return browse(null,hit)
      }
      const navigation=canOpen&&csharp&&file.patch&&!getStatus().stats.textOnly
        ?reviewNavigation({params:revisionParams(revision,row),path,current,getStatus,githubLink,
            request:readVisible,queue:revisions,onMonitor:monitor,
            jump,esc,icon,snippet}):null
      // Every file in this stream uses the same revision. The monitor
      // refreshes badges when the index actually changes.
      if(navigation&&(!feed||feed.preparing!==revision)){
        if(feed)feed.preparing=revision
        updateBadges(revision)
      }
      const submitComment=async (input,reply=false)=>{
        let c
        if(row.source==='demo'){
          c={...input,author:'You · Demo',date:new Date().toISOString()}
          try{sessionStorage.setItem(notesKey(),JSON.stringify([...data.comments,c]))}
          catch{throw Error('This tab could not store demo comments. Check browser storage.')}
        }else{
          if(blockedAccount===data)throw Error('The GitHub account changed. Refresh this review before publishing comments.')
          if(checking===data)throw Error('Checking the latest revision. Try posting again in a moment.')
          if(stale===data||!current())throw Error('Refresh this review before publishing comments.')
          c=await request(reply?'pull/reply':'pull/comment',{repo:row.repo,number:row.number},
            {...input,head:data.headSha,accountId:data.accountId})
        }
        data.comments.push(c)
        if(current()){renderFiles();find('.rv-notice').hidden=true}
        return c
      }
      const demo=row.source==='demo'&&!data.pullHead
      const github=row.source==='github'&&data.canComment
      function onSelect(line,side){
        if(!current())return
        activate()
        anchor={line,side,head:data.headSha||data.sha}
        setLink()
      }
      function onMissingLine(){
        if(!current()||focused!==i)return
        anchor=null
        setLink()
        const notice=find('.rv-notice')
        notice.textContent='The requested line is unavailable in this revision. Copy link will share the file.'
        notice.hidden=false
      }
      const canComment=(demo||data.canComment)&&!file.truncated&&!file.binary
      const commentHint=canComment?null:
        data.pullHead?'Commit diff · Select All changes to review comments or add one on the current PR.':
        !row.number?'This is a commit diff. Open the pull request in Pull requests to comment on its changed lines.':
        !data.canComment?'Read-only · '+readOnlyReason(row,data):
        file.binary?'Binary files do not support new line comments.':
        'This patch is incomplete. Open the PR on GitHub to start a new line comment.'
      const draftStore=(github||demo)&&blockedAccount!==data?githubDrafts({...draftScope,path}):null
      const saved=position?.saved??(row.number&&!position&&!focusDraft?positions.get(positionKey(),path):null)
      const accountId=data.accountId??row.accountId
      const compareParams=row.number?{...pullParams(row,data.pullHead||data.headSha),path,
        ...(data.pullHead?{id:data.sha}:{}),...(accountId?{accountId}:{})}:{id:data.sha,path}
      const comparison=config.smartDiff?{
        path,sha:data.headSha||data.sha,current,signal,
        hasFile:target=>data.files.some(f=>f.path===target),
        jump:(target,line,side)=>{
          if(!current())return
          const index=data.files.findIndex(f=>f.path===target)
          if(index>=0)void visit(index,line,side)
        },
        load:()=>readVisible('review/compare',compareParams),
        onTree:create=>{
          if(!current())return
          view.tree=create()
          view.tree.addEventListener('click',event=>{
            if(filesOverlay.matches&&event.target.closest('.sd-entry')){
              find('.rv-main').classList.remove('rv-expanded')
              syncTree()
            }
          })
          if(i===focused)markFile(true)
        }
      }:null
      const layout=diffPreferences(rowKey(row))
      const viewMode=slot?{state:layout.state,save(){
        layout.save()
        stream?.each((other,index)=>{if(index!==i)other.syncLayout(layout.state)})
      }}:layout
      const autoFold=!!row.number&&!position&&!focusDraft&&!commentKinds.has(i)&&collapseFile(path,masks)
      const folds=slot?.folds??saved?.folds??{file:autoFold}
      const onHistory=row.number&&revision?()=>{
        if(current())showFileHistory(path,{...pullParams(row,data.pullHead||data.headSha),...(accountId?{accountId}:{})},
          file.previousPath,data.sha)
      }:null
      const sides=row.number&&!data.pullHead
        ?{left:'Base',right:'Head',leftDetail:data.base,rightDetail:data.head}
        :{left:'Parent',right:'Commit',leftDetail:short(data.parent),rightDetail:short(data.sha)}
      const view=renderDiff(dest,{file,sides,comments:commentsForFile(i),canComment,commentHint,onOpen,onHistory,navigation,comparison,
        locations:commentLocations(),githubLink,viewMode,viewport:slot?dest.parentElement:null,
        folds:row.number&&!slot&&!position?.saved ? {...folds,full:true} : folds,
        onSplit:adaptSplit,onMissingLine,
        autoReveal:!!(row.number&&!folds.file&&!slot&&!position&&!focusDraft&&!saved),
        onComment:submitComment,onReply:github?input=>submitComment(input,true):null,draftStore,
        questions:!file.binary?questions:null,
        focusDraft,onDraftChange:message=>{
          if(!current())return
          if(blockedAccount===data&&!dirty())return void refreshPull()
          markDrafts()
          const notice=find('.rv-notice')
          if(message){notice.hidden=false;notice.textContent=message}
          else if(!dirty()&&notice.textContent===notice.dataset.draftMessage)notice.hidden=true
        },
        reviewer:github?{login:data.reviewer,avatarId:data.reviewerAvatarId}:null,
        demo,onSelect,focusLine:slot||position?.saved?null:position?.line,focusSide:position?.side})
      if(!slot&&position?.saved&&position.line)view.focusLine(position.line,position.side,{center:false})
      const scroll=dest.querySelector('.rd-scroll')
      // Replacing a focused diff control (or hiding the files overlay) can
      // leave focus on the body. Preserve keyboard navigation through J/K.
      if(!slot&&active()&&document.activeElement===document.body)scroll?.focus({preventScroll:true})
      // Fold once per file so reopening the description keeps it visible while reading.
      if(!slot)scroll?.addEventListener('scroll',function startReading(){
        if(scroll.scrollTop<32||!scroll.isConnected)return
        scroll.removeEventListener('scroll',startReading)
        compactSummary(true)
      })
      if(!slot&&saved&&scroll&&!dest.querySelector('.rd-input')&&(!view.restoring||saved.folds?.full)){
        if(saved.top>=32)compactSummary(true)
        const restoreScroll=()=>{
          if(!current()||dest.querySelector('.rd-input'))return
          scroll.scrollTop=saved.top
          scroll.scrollLeft=saved.left
          view.restoreLine(saved.folds?.anchor)
        }
        // Register the view immediately so folding and switching files while
        // context loads still save the user's latest choices.
        if(view.restoring)view.restoring.then(restoreScroll)
        else restoreScroll()
      }
      if(commentHint&&data.pull&&!data.canComment&&canChooseAccount(row)){
        dest.querySelector('.rd-comment-hint span')?.insertAdjacentHTML('beforeend',' '+reviewAccount(row,data))
      }
      if(commentHint&&!demo&&/^https:\/\/github\.com\//.test(data.pull?.url)){
        const files=document.createElement('a')
        files.textContent='Files changed on GitHub ↗'
        files.href=data.pull.url+'/files'
        files.target='_blank'
        files.rel='noopener noreferrer'
        dest.querySelector('.rd-comment-hint span')?.append(' ',files)
      }
      return view
    }catch(error){
      if(current())dest.innerHTML=note(error.message)+control('retry-file','Retry')
    }
  }
  async function openBlame({blame,preferred:path,blameText,pullOnly},serial){
    const commit=()=>open('commits',{id:blame,preferred:path})
    function unavailable(message='Could not open a merged pull request for '+short(blame)){
      if(!pullOnly)return commit()
      close()
      toast(message)
    }
    clearDetail()
    if(!config.origin||config.offline&&!config.demo)return unavailable('Pull request lookup is unavailable for this repository')
    rows=[]
    listRead?.abort()
    listRead=new AbortController()
    const {signal}=listRead
    const work=find('.rv-work')
    work.innerHTML=loading('Finding merged pull request for '+esc(short(blame))+'…')
    work.firstElementChild.insertAdjacentHTML('beforeend','<button class="rd-open">Open commit '+esc(short(blame))+'</button>')
    work.querySelector('button').onclick=commit
    let match,data
    try{
      match=await request('commit/pull',{id:blame},null,signal)
      if(serial!==generation)return
      if(!match.number||match.repo!==config.origin)return unavailable('No merged pull request found for '+short(blame))
      const {repo,number,source}=match
      data=await request('pull',{repo,number,source},null,signal)
      if(serial!==generation)return
      if(data.pull?.number!==number||data.pull.state!=='merged'||
         (match.accountId && match.accountId!==data.accountId))return unavailable()
    }catch{
      if(serial===generation)return unavailable()
      return
    }
    const row={...match,...data.pull,fromBlame:true}
    const index=data.files.findIndex(f=>f.path===path||f.previousPath===path)
    const target=index<0?null:await readPatch(row,data,index,signal).catch(()=>null)
    if(serial!==generation)return
    if(index>=0&&!target)return unavailable()
    if(target)preferred=target.path
    const line=blameAddition(target,blameText)
    repo=match.repo
    state='merged'
    requestedByMe=false
    author=query=''
    filters()
    rows=[row]
    list()
    compactQueue(true)
    await choose(row,line?{line,side:'RIGHT',head:data.headSha}:null,data)
    // Do not make opening an old PR wait for the first page of the queue.
    if(serial===generation && selectedRow(row))void load({quiet:true})
  }
  async function open(next='pulls',initial={}){
    if(!getStatus()?.sha||!proceed())return
    if(next==='pulls'&&!initial.blame){
      if(resume&&!initial.number)initial=resume
      if(returnToRow&&!initial.number)initial={...initial,returnToRow}
      resume=returnToRow=null
    }
    if(!active()){
      const editor=editorParams(location.hash)
      lastHash=editor.size?'#'+editor:''
      root.showModal()
      refreshTimer=setInterval(()=>{
        if(view==='pulls'&&!graphOpen&&!loadingList&&rows.length<=30&&!obsolete&&!document.hidden&&!root.querySelector('input:focus'))
          void load({quiet:true})
      },90000)
    }
    const serial=++generation
    clearTimeout(timer)
    view=next;path=initial.path||'';preferred=initial.preferred||''
    unfilteredLog=null
    if(initial.number){state='all';author=query='';requestedByMe=false}
    if(initial.id)commitAuthor=commitQuery=''
    if(initial.log){
      commitAuthor=initial.log.commitAuthor
      commitQuery=initial.log.commitQuery
      unfilteredLog=initial.log.unfilteredLog
    }
    shell()
    try{
      config??=await request('reviews')
      if(serial!==generation)return
      if(initial.blame)return openBlame(initial,serial)
      if(!config.repositories.includes(repo))repo=config.repositories.length===1?config.repositories[0]:''
      if(initial.repo&&config.repositories.includes(initial.repo))repo=initial.repo
      filters()
      if(initial.returnRoute&&initial.repo===config.origin){
        const row=await cache.recover(initial,initial.returnRoute,request)
        if(serial!==generation)return
        if(row){
          // Paint the selected file without waiting for the GitHub queue.
          // choose() will recheck permissions, both SHAs and comments.
          rows=[row]
          list()
          compactQueue(true)
          await choose(row,initial.anchor)
          if(serial===generation)void load({quiet:true,restoring:true})
          return
        }
      }
      await load({initial})
    }catch(error){if(serial===generation)find('.rv-work').innerHTML=note(error.message)}
  }
  async function refreshPull(background=false,preview=false){
    const row=selected,data=details
    if(refreshing===data||obsolete)return
    refreshing=data
    const id=detailId
    const initialComments=new Set(data.comments||[])
    const notice=find('.rv-notice'),live=find('.rv-live')
    const current=()=>id===detailId&&details===data&&active()&&!obsolete
    live.textContent=preview?'Cached · Checking GitHub…':'Refreshing comments…'
    live.classList.toggle('rv-checking',preview)
    try{
      const params={repo:row.repo,number:row.number,source:row.source}
      if(background&&data.diffKey)params.knownDiff=data.diffKey
      const fresh=mergeReview(await request('pull',params,null,detailRead.signal),data)
      if(!current())return
      const sameAccount=fresh.accountId===data.accountId
      if(!sameAccount)cache.clear()
      if(!sameAccount&&dirty()){
        accountChanged(data)
        live.textContent='GitHub account changed'
        return
      }
      if(sameAccount&&blockedAccount===data){
        blockedAccount=null
        notice.hidden=true
      }
      const sameDiff=sameAccount&&fresh.headSha===data.headSha&&fresh.canComment===data.canComment&&
        fresh.readOnlyReason===data.readOnlyReason&&fresh.reviewer===data.reviewer&&
        fresh.pull.title===data.pull.title&&fresh.pull.state===data.pull.state&&fresh.pull.draft===data.pull.draft&&
        fresh.body===data.body&&fresh.base===data.base&&fresh.baseSha===data.baseSha&&fresh.head===data.head&&
        fresh.truncated===data.truncated&&(fresh.files===data.files||fresh.files.length===data.files.length&&fresh.files.every((file,index)=>
          ['path','previousPath','status','contentId','patch','truncated','binary'].every(key=>file[key]===data.files[index][key])))
      const comments=fresh.comments||[]
      const ids=new Set(comments.map(comment=>comment.id))
      for(const comment of data.comments||[]){
        if(sameAccount&&!initialComments.has(comment)&&!ids.has(comment.id)){
          comments.push(comment)
          ids.add(comment.id)
        }
      }
      fresh.comments=comments
      if(!sameDiff){
        cache.remove(row)
        stale=data
        if(dirty()||(background&&!preview&&sameAccount)){
          notice.hidden=false
          notice.textContent=dirty()?'This PR changed. Keep or discard your draft before refreshing the review.':
            'This PR changed. Refresh to load the latest revision.'
          live.textContent='Review changed'
          return
        }
        preferred=data.files[focused]?.path||''
        live.textContent='Review updated'
        await choose(row,anchor,fresh)
      }else{
        if(stale===data)notice.hidden=true
        stale=null
        data.comments=comments
        data.pull=fresh.pull
        data.diffKey=fresh.diffKey
        selected={...row,...fresh.pull}
        cache.save(selected,data)
        renderFiles()
        if(stream)stream.each((view,i)=>view.updateComments(commentsForFile(i)))
        else diffView?.updateComments(commentsForFile(focused))
        live.textContent='Comments refreshed'
      }
      if(!background&&active())void load({quiet:true,refresh:true})
    }catch(error){
      if(!current())return
      if(preview||error.status===409){
        cache.remove(row)
        stale=data
      }
      live.textContent='Refresh failed'
      notice.hidden=false
      notice.textContent=(preview?'Showing a cached diff. Refresh before posting. ':'')+error.message
    }finally{
      if(id===detailId){
        live.classList.remove('rv-checking')
        if(refreshing===data)refreshing=null
        if(checking===data)checking=null
      }
    }
  }
  async function fromLink(hash){
    const pr=Number(hash.get('pr')),preferred=hash.get('diff')
    const line=Number(hash.get('diffLine')),side=hash.get('diffSide')
    const anchor=Number.isSafeInteger(line)&&line>0&&['LEFT','RIGHT'].includes(side)?{line,side,head:hash.get('diffHead')}:null
    if(Number.isInteger(pr)&&pr>0)await open('pulls',{number:pr,repo:hash.get('repo'),source:hash.get('source'),preferred,anchor,
      prCommit:hash.get('prCommit')||undefined,returnRoute:hash.toString()})
    else if(hash.get('commit')){
      const id=hash.get('commit')
      const log=restoredLog?.id===id&&restoredLog.repository===getStatus().stats.repositoryKey?restoredLog:null
      await open('commits',{id,preferred,anchor,log,path:log?.path})
    }
  }
  root.addEventListener('click',async event=>{
    const b=event.target.closest('button')
    if(!b)return
    if(b.dataset.row!=null){
      const row=rows[+b.dataset.row]
      if(row?.number){
        if(!proceed())return
        compactQueue(true)
        if(selectedRow(row)&&details?.pull)return
      }
      return choose(row)
    }
    if(b.dataset.flow){
      if(continuous===(b.dataset.flow==='all')||!proceed())return
      const i=focused>=0?focused:fileOrder[0]
      leaveFile()
      diffView=null
      continuous=b.dataset.flow==='all'
      try{localStorage.setItem('atlas.reviewFlow',b.dataset.flow)}catch{}
      syncFlow()
      return showFile(i,null,null,{restore:true})
    }
    if(b.dataset.viewed!=null)return toggleViewed(+b.dataset.viewed)
    if(b.dataset.rvfile!=null)return showFile(+b.dataset.rvfile)
    if(b.dataset.rvcomment!=null)return findComment(find('.rv-comments')?.comments?.[+b.dataset.rvcomment])
    if(b.dataset.layout){
      if(b.dataset.layout===layout.mode)return
      if(!layout.set(b.dataset.layout))toast('File layout applies to this tab only.')
      renderFiles()
      return revealFile()
    }
    if(b.dataset.rvdir!=null){
      setFolder(b,b.getAttribute('aria-expanded')!=='true')
      keyboard.sync()
      return folderControl()
    }
    const action=b.dataset.rv
    if(!action)return
    if(action==='skip')return keyboard.changes()
    if(action==='trail-back'||action==='trail-forward')return retrace(action==='trail-forward')
    if(action==='browse')return browse()
    if(action==='queue'){
      if(splitRestore==='queue')splitRestore=null
      return compactQueue(b.getAttribute('aria-expanded')==='true')
    }
    if(['clear-query','clear-filters','clear-discussions','clear-updated','show-viewed','unread-all'].includes(action)){
      const all=action==='clear-filters'||action==='unread-all'
      setFilters(all||action==='clear-query'?'':find('#rv-findfile')?.value||'',!all&&action!=='show-viewed'&&hideViewed,
        all||action==='clear-discussions'?'':commentFilter,!all&&action!=='clear-updated'&&onlyUpdated)
      renderFiles()
      if(action==='unread-all')return nextUnread()
      return
    }
    if(action==='folders'){
      const expand=b.dataset.expand==='true'
      for(const folder of many('[data-rvdir]'))setFolder(folder,expand)
      keyboard.sync()
      return folderControl()
    }
    if(action==='summary')return compactSummary(b.getAttribute('aria-expanded')==='true')
    if(action==='copy'){
      try{await navigator.clipboard.writeText(location.href);b.textContent='Copied'}catch{b.textContent='Copy failed'}
      setTimeout(()=>{if(b.isConnected)setLink()},1500)
      return
    }
    if(action==='refresh'&&selected?.source==='github'&&details?.pull){
      clearTimeout(timer)
      return refreshPull()
    }
    if(view==='pulls'&&(Object.hasOwn(states,action)||['requested','reset','more'].includes(action))){
      clearTimeout(timer)
      if(action==='more')return loadingList?undefined:load({append:true,filtering:true})
      readFilters()
      if(action==='reset'){
        state='all';query=author='';requestedByMe=false
        filters()
      }else if(action==='requested'){
        requestedByMe=!requestedByMe
        b.setAttribute('aria-pressed',requestedByMe)
      }else{state=action;markFilters()}
      return load({filtering:true})
    }
    if(!proceed())return
    clearTimeout(timer)
    if(action==='account'&&canChooseAccount(selected)&&!obsolete){
      const data=details
      return chooseReviewAccount(selected.number,()=>{
        cache.clear()
        if(!active()||obsolete||details!==data)return
        if(!proceed())return accountChanged(data)
        // Re-resolve Git refs through GitHub and check the PR for the new reviewer.
        void load({refresh:true,initial:{...selected,source:'github',preferred:data.files[focused]?.path,anchor}})
      })
    }
    readFilters()
    switch(action){
      case 'close':return close()
      case 'pr-commits':return showCommits()
      case 'all-changes':return choose(selected)
      case 'updated':
        setFilters(find('#rv-findfile')?.value||'',false,commentFilter,!onlyUpdated)
        renderFiles()
        if(!stream&&matches.length&&!matchesFilter(focused))return showFile(matches[0])
        return
      case 'hide-viewed':
        setFilters(find('#rv-findfile')?.value||'',!hideViewed,commentFilter,false)
        return renderFiles()
      case 'back':return root.classList.remove('rv-chosen')
      case 'branches':return branches?.()
      case 'change-map':return changedAssemblies()
      case 'parent-map':return changedAssemblies(true)
      case 'assemblies':return assemblies?.()
      case 'pulls':case 'commits':if(view!==action)return open(action);return
      case 'file-history':return open('commits',{path:currentPath(),preferred:currentPath()})
      case 'all-history':return open('commits')
      case 'reset':
        commitAuthor=commitQuery=''
        filters()
        return load({filtering:true})
      case 'more':if(!loadingList)return load({append:true});break
      case 'refresh':
        if(obsolete&&reloadLog(location.href))return
        return config?load({refresh:true,initial:{...selected,id:selected?.sha,prCommit:chosenCommit,preferred:details?.files[focused]?.path,anchor}}):open(view)
      case 'retry':return choose(selected,null,null,chosenCommit)
      case 'retry-file':return showFile(focused,null,null,{reload:true})
      case 'drafts':return showDrafts()
      case 'clear-notes':
        if(selected?.source==='demo'){
          sessionStorage.removeItem(notesKey())
          details.comments=[]
          renderFiles()
          if(stream)return stream.each(view=>view.updateComments([]))
          return showFile(focused,anchor)
        }
        return
      case 'viewed':return toggleViewed()
      case 'unread':return nextUnread()
      case 'prev':return showFile(stepFile(-1))
      case 'next':return showFile(stepFile(1))
      case 'toggle-files':
        if(splitRestore==='files')splitRestore=null
        find('.rv-main').classList.toggle(filesOverlay.matches?'rv-expanded':'rv-collapsed')
        syncTree()
        if(b.getAttribute('aria-expanded')==='true')revealFile()
        return
    }
  })
  document.addEventListener('keydown',event=>{
    if(!active()||event.defaultPrevented||event.isComposing)return
    if(event.target!==document.body&&event.target.closest('dialog')!==root)return
    if(event.altKey&&!event.ctrlKey&&!event.metaKey&&!event.shiftKey&&event.code==='Digit6'&&getStatus().stats.unityMode){
      event.preventDefault()
      if(!event.repeat&&proceed())assemblies?.()
      return
    }
    if((event.ctrlKey||event.metaKey)&&!event.altKey&&
        ((!event.shiftKey&&event.code==='KeyK')||(event.shiftKey&&event.code==='KeyF'))){
      event.preventDefault()
      if(!event.repeat)searchRevision(event.shiftKey?'text':'all')
      return
    }
    if(event.target.closest('textarea,input,select,[contenteditable=true]'))return
    if((event.ctrlKey||event.metaKey)&&!event.altKey&&!event.shiftKey&&event.code==='KeyF'&&diffView?.find){
      event.preventDefault()
      diffView.find()
      return
    }
    if(event.altKey&&!event.ctrlKey&&!event.metaKey&&['ArrowLeft','ArrowRight'].includes(event.key)){
      event.preventDefault()
      if(!event.repeat)void retrace(event.key==='ArrowRight')
      return
    }
    if(event.ctrlKey||event.metaKey||event.altKey)return
    if(event.code==='KeyV'&&!event.repeat)toggleViewed()
    if(event.key==='F7'&&diffView?.step){
      event.preventDefault()
      diffView.step(event.shiftKey?-1:1)
    }
    if(event.code==='KeyJ'||event.code==='KeyK'){
      event.preventDefault()
      void showFile(stepFile(event.code==='KeyJ'?1:-1))
    }
  })
  function updateBadges(preparing){
    const stats=latestMonitor||getStatus().stats.monitor
    const pool=stats?.items||[]
    const items=new Map(pool.map(item=>[item.sha,item]))
    const byNumber=new Map(pool.filter(item=>item.number).map(item=>[item.number,item]))
    for(const button of many('[data-row]')){
      const row=rows[button.dataset.row]
      if(!row||row.number&&row.repo!==config.origin)continue
      const sha=(selectedRow(row)?details?.pullHead||localRevision():null)||row.headSha||row.fullSha||row.sha||cache.peek(row)?.data.headSha
      const badge=button.querySelector('.rv-index')
      const item=sha===getStatus().sha&&getStatus().ready?{state:'ready',sha}:
        sha?items.get(sha)??(sha===preparing?{state:'preparing',sha}:null):byNumber.get(row.number)
      const label=!item?(row.number?'On demand':''):!sha&&item.state==='ready'?'Recent index':indexLabel(item)
      if(badge.textContent!==label)badge.textContent=label
      badge.hidden=!label
      badge.dataset.state=item?.state||'idle'
      badge.style.setProperty('--indexed',Math.min(100,Math.max(0,Math.floor(item?.progress||0)))+'%')
      badge.title=item?(sha?'Code navigation · ':'Last known revision · ')+short(item.sha)+
        (item.state==='indexing'&&stats?.currentBuild?.stageLabel?' · '+stats.currentBuild.stageLabel:''):
        'Open a C# diff to load navigation from cache or start indexing'
    }
  }
  function monitor(stats){
    latestMonitor=stats
    const live=find('.rv-live')
    if(!live||!stats)return
    updateBadges()
    if(view!=='pulls'||refreshing)return
    live.title=''
    const item=stats.items?.find(i=>i.sha===localRevision())
    if(item)live.textContent=indexLabel(item)+' · '+short(item.sha)
    else if(stats.building)live.textContent='Indexing '+short(stats.target)+' · '+stats.progress+'%'
    else if(stats.error||stats.failed){live.textContent='Monitor issue';live.title=stats.error||stats.failed}
    else if(stats.interval&&stats.checked)live.textContent=(stats.source==='git'?'Git refs · ':'Origin · ')+stats.open+(stats.open>=100?'+':'')+' open · '+stats.interval+'s'
    else if(stats.ready&&stats.target===details?.headSha)live.textContent=short(stats.target)+' indexed'
    else live.textContent=''
  }
  return {open,close,active,outdated,fromLink,monitor,reloadLog,settings:panel=>workspace.settings(panel),
    activeRevision:()=>active()&&!obsolete&&!document.hidden?localRevision():null,history:showFileHistory,update:nav.update,setEditorHash(hash){lastHash=hash}}
}
