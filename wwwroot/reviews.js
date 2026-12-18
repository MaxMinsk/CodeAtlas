import {renderDiff} from './diff.js'
import {avatar} from './avatars.js'
import {reviewNavigation} from './review-navigation.js'

export function githubDrafts({repo,number,head,path,accountId}, storage=()=>sessionStorage){
  if(!repo||!number||!head||!path||!accountId)return null
  const prefix='atlas.reviewDraft.'+JSON.stringify([repo,number,head,path,accountId])+'.'
  const key=target=>prefix+JSON.stringify([target.line,target.side,target.commentId||0])
  return {
    load(){
      try{
        const session=storage()
        let latest
        for(let i=0;i<session.length;i++){
          const name=session.key(i)
          if(!name?.startsWith(prefix))continue
          const draft=JSON.parse(session.getItem(name))
          if(!draft?.target||name!==key(draft.target)||typeof draft.body!=='string'||!draft.body||
            !(draft.updated>0)||!['LEFT','RIGHT'].includes(draft.target.side)||
            !Number.isSafeInteger(draft.target.line)||draft.target.line<0||
            (draft.target.commentId
              ? !Number.isSafeInteger(draft.target.commentId)||draft.target.commentId<1
              : draft.target.line===0||typeof draft.target.text!=='string'))continue
          if(!latest||draft.updated>latest.updated)latest=draft
        }
        return latest
      }catch{return undefined}
    },
    save(target,body){
      try{
        const session=storage()
        if(body)session.setItem(key(target),JSON.stringify({target,body,updated:Date.now()}))
        else session.removeItem(key(target))
        return true
      }catch{return false}
    }
  }
}

export function createReviews({getStatus,currentPath,openFile,toast,icon,esc,snippet}){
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
  const githubSetup='Choose an account in Settings → Git & GitHub, or run gh auth login on the server and restart CodeAtlas.'
  const active=()=>root.open
  const dirty=()=>!!find('[data-dirty="true"]')
  const mobile=()=>matchMedia('(max-width:849px)').matches
  const filesOverlay=()=>matchMedia('(max-width:1080px)').matches
  let config,view,repo='',author='',query='',state='all',path='',preferred='',rows=[],selected,details,focused=-1
  let generation=0,detailId=0,fileId=0,lastHash='',timer,refreshTimer,obsolete=false,loadingList=false
  const authors=new Set(),commitAuthors=new Set()
  let commitAuthor="",commitQuery="",fileQuery=""
  let viewed=new Set(),anchor,diffView,commentFiles=new Map(),refreshing,blockedAccount
  function notesKey(){return 'atlas.demoNotes.'+rowKey(selected)+'.'+details.headSha}
  function demoNotes(){
    try{
      const notes=JSON.parse(sessionStorage.getItem(notesKey())||'[]')
      return Array.isArray(notes)?notes.filter(n=>n&&typeof n.body==='string'&&typeof n.path==='string'):[]
    }catch{return []}
  }
  function viewKey(){return 'atlas.review.'+rowKey(selected)}
  function readViewed(){
    viewed=new Set()
    if(!details.pull||!details.headSha)return
    try{
      const saved=JSON.parse(localStorage.getItem(viewKey()))
      if(saved?.head===details.headSha&&Array.isArray(saved.paths)){
        const paths=new Set(saved.paths)
        for(const f of details.files)if(paths.has(f.path))viewed.add(f.path)
      }
    }catch{/* Local storage may be disabled. */}
  }
  function toggleViewed(){
    const file=details?.files[focused]
    if(!file||!details.pull)return
    if(!viewed.delete(file.path))viewed.add(file.path)
    try{
      localStorage.setItem(viewKey(),JSON.stringify({head:details.headSha,paths:[...viewed]}))
    }catch{/* Keep the current review usable in memory. */}
    markFile()
  }
  const staleMessage='The indexed revision changed. Return to code to load the new version.'
  function outdated(){
    obsolete=true
    const notice=find('.rv-notice')
    if(notice){notice.hidden=false;notice.textContent=staleMessage}
  }
  function accountChanged(data){
    blockedAccount=data
    const notice=find('.rv-notice')
    notice.hidden=false
    notice.textContent=dirty()
      ?'The GitHub account changed. Copy or cancel your draft, then refresh this review.'
      :'The GitHub account changed. Refresh this review before publishing comments.'
  }
  function proceed(){
    if(!dirty())return true
    find('.rd-input')?.focus()
    const notice=find('.rv-notice')
    notice.hidden=false
    notice.textContent=selected?.source==='demo'?'Save or cancel your demo comment first.':'Publish or cancel your draft before leaving this diff.'
    return false
  }
  function close(){
    if(!proceed())return
    generation++;detailId++;fileId++
    clearInterval(refreshTimer);clearTimeout(timer)
    root.close()
    root.replaceChildren()
    history.replaceState(null,'',location.pathname+location.search+lastHash)
    if(obsolete)location.reload()
  }
  window.addEventListener('beforeunload',event=>{
    if(dirty()){event.preventDefault();event.returnValue=''}
  })
  root.addEventListener('cancel',e=>{e.preventDefault();close()})
  async function request(route,params={},body){
    const s=getStatus()
    const url='/api/'+route+'?'+new URLSearchParams({sha:s.sha,...params})
    const response=await fetch(url,{cache:'no-store',...(body?{
      method:'POST',headers:{'Content-Type':'application/json','X-CodeAtlas-Session':s.stats.serverId},
      body:JSON.stringify(body)
    }:{})})
    const data=await response.json().catch(()=>null)
    if(!response.ok)throw Object.assign(Error(data?.error||'Unable to load review ('+response.status+')'),
      {status:response.status,retryable:data?.retryable===true})
    return data
  }
  function setLink(){
    if(!selected)return
    const params=new URLSearchParams(lastHash.slice(1))
    if(view==='pulls'){
      params.set('pr',selected.number)
      params.set('repo',selected.repo)
      params.set('source',selected.source)
    }else params.set('commit',selected.sha)
    const current=details?.files[focused]
    if(current)params.set('diff',current.path)
    if(anchor){
      params.set('diffLine',anchor.line)
      params.set('diffSide',anchor.side)
      if(details.headSha)params.set('diffHead',details.headSha)
    }
    history.replaceState(null,'','#'+params)
  }
  function localRevision(){
    return details && (!selected.number||selected.repo===config.origin) ? details.headSha||details.sha : null
  }
  function revisionParams(id,row){
    return row.number?{id,number:row.number,repo:row.repo,source:row.source}:{id}
  }
  async function browse(line,hit){
    const id=localRevision()
    if(!id||!proceed())return
    const seq=fileId
    const target=details.files[focused]
    const path=hit?.file||(!target?.binary&&target?.status!=='removed'?target?.path:null)
    if(!selected.number&&id===getStatus().sha&&path){
      close()
      if(!obsolete)await openFile(hit||{file:path,line})
      return
    }
    const notice=find('.rv-notice')
    notice.hidden=false
    notice.textContent='Preparing '+short(id)+'…'
    try{
      await request('revision',revisionParams(id,selected),{})
      if(seq!==fileId||!proceed())return
      const url=new URL('/',location.origin)
      url.searchParams.set('revision',id)
      url.searchParams.set('back',location.hash.slice(1))
      if(path)url.hash=new URLSearchParams({file:path,line:hit?.line||line||1,col:hit?.column||1})
      location.assign(url)
    }catch(error){
      if(seq===fileId)notice.textContent=error.message
    }
  }
  function shell(){
    root.classList.remove('rv-chosen')
    root.innerHTML='<div class="rv-top">'+control('close','<span>Code</span>','arrow-left')+
      (window.__TAURI__?.core?.invoke?'<button class="projectPicker" aria-haspopup="dialog" title="Switch project"><strong class="clip">'+esc(getStatus().stats.name)+'</strong>'+icon('chevron-down','small')+'</button>':'<strong class="rv-brand">'+esc(getStatus().stats.name)+'</strong>')+'<i></i>'+
      '<div class="rv-tabs">'+control('pulls','Pull requests')+control('commits','Commits')+'</div>'+
      '<div class="spacer"></div><span class="rv-live"></span>'+control('refresh','<span>Refresh</span>','refresh-cw')+
      '<button data-rv="close" title="Close (Esc)" aria-label="Close review">'+icon('x')+'</button></div>'+
      '<div class="rv-notice" role="alert" hidden></div><div class="rv-layout">'+
      '<div class="rv-side"><div class="rv-filters"></div><div class="rv-list" aria-label="Review queue"></div>'+
      '<div class="rv-footer"></div></div><div class="rv-work"></div></div>'
    find('[data-rv="'+view+'"]').classList.add('rv-active')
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
      inputs('Search PRs or #',query,author)
    markFilters()
    if(view==='pulls'&&sources.length){
      find('#rv-repo').onchange=e=>{
        if(!proceed()){e.target.value=repo;return}
        repo=e.target.value;authors.clear();author='';filters();load()
      }
    }
    for(const input of many('.rv-fields input')){
      input.oninput=()=>{
        clearTimeout(timer)
        timer=setTimeout(()=>{if(proceed()){readFilters();load()}},450)
      }
      input.onkeydown=e=>{
        if(e.key==='Enter'&&proceed()){clearTimeout(timer);readFilters();load()}
      }
    }
  }
  function readFilters(){
    if(!find('#rv-author'))return
    if(view==='commits'){
      commitAuthor=find('#rv-author').value.trim()
      commitQuery=find('#rv-query').value.trim()
      return
    }
    author=find('#rv-author').value.trim().replace(/^@/,'')
    query=find('#rv-query').value.trim()
  }
  function markFilters(){
    const current=view==='pulls'?state:path?'file-history':'all-history'
    for(const b of many('.rv-toggle button')){
      b.classList.toggle('rv-active',b.dataset.rv===current)
      b.setAttribute('aria-pressed',b.dataset.rv===current)
    }
  }
  function rowKey(r){return r.number?r.repo+'#'+r.number:r.sha}
  function selectedRow(r){return selected&&(rowKey(selected)===rowKey(r)||!r.number&&selected.sha?.startsWith(r.sha))}
  function list(){
    const current=find('.rv-list')
    const top=current.scrollTop
    current.innerHTML=rows.map((row,i)=>{
      const title=row.number?row.title:row.message
      const line=row.number?chip(row)+'<span>#'+row.number+'</span>'+(!repo?'<span class="clip">'+esc(row.repo)+'</span>':''):
        icon('git-commit-horizontal')+'<code>'+esc(row.sha)+'</code>'
      return '<button class="rv-row '+(selectedRow(row)?'rv-current':'')+'" data-row="'+i+'" title="'+esc(title)+'">'+
        '<div>'+line+'<time>'+date(row.date)+'</time></div><strong>'+esc(title||'(no subject)')+'</strong>'+
        '<small class="clip">'+avatar(row.author,row.avatarId)+esc(row.author||'Unknown author')+'</small></button>'
    }).join('')
    current.scrollTop=top
  }
  function clearDetail(message='Select a review to see its changes.'){
    selected=details=null;focused=-1
    diffView=null
    detailId++;fileId++
    history.replaceState(null,'',location.pathname+location.search+lastHash)
    find('.rv-work').innerHTML=note(message)
    root.classList.remove('rv-chosen')
  }
  async function load({append=false,refresh=false,initial,quiet=false}={}){
    const serial=++generation
    loadingList=true
    const queue=find('.rv-list'),footer=find('.rv-footer'),notice=find('.rv-notice')
    if(!append&&!quiet){
      clearDetail(view==='pulls'?'Choose a pull request to review.':'Choose a commit to see its diff.')
      rows=[];queue.innerHTML=loading(view==='pulls'?'Loading pull requests…':'Loading commits…')
    }
    if(!quiet)footer.replaceChildren()
    if(!obsolete&&!quiet)notice.hidden=true
    const page=append?Number(footer.dataset.next||2):1
    let more=false,source='',total=0,warnings=[]
    try{
      if(view==='commits'){
        const data=await request('history',{offset:rows.length,q:commitQuery,author:commitAuthor,...(path?{path}:{})})
        if(serial!==generation)return
        rows.push(...data)
        for(const row of data)commitAuthors.add(row.author)
        more=data.length===50
        source='git-history'
      }else{
        const repos=repo?[repo]:config.repositories
        if(!repos.length){
          queue.innerHTML=note(config.offline?'GitHub is disabled by --offline.':'No GitHub origin. Start CodeAtlas with --review-repo owner/name to add a repository.')
          return
        }
        const results=await Promise.allSettled(repos.map(name=>request('pulls',{repo:name,state,q:query,author,page,refresh})))
        if(serial!==generation)return
        const pageRows=[]
        for(const [idx,res] of results.entries()){
          if(res.status==='rejected'){warnings.push(repos[idx]+' · '+res.reason.message);continue}
          const {list:batch,source:via,repository,auth}=res.value
          if(quiet&&details?.pull&&selected?.source==='github'&&selected.repo===repository&&
            Object.hasOwn(res.value,'accountId')&&res.value.accountId!==details.accountId){
            accountChanged(details)
            return
          }
          if(res.value.limited)warnings.push(repository+' · Showing up to 300 Git refs, prioritizing open PRs.')
          if(!source||via==='git')source=via
          if(auth==='anonymous')warnings.push('Public GitHub access · '+githubSetup)
          for(const person of batch.authors)authors.add(person)
          pageRows.push(...batch.items.map(r=>({...r,repo:repository,source:via})))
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
        if(source==='git')warnings.unshift('Git refs · Read-only. Authors and titles come from commits. '+githubSetup)
        if(source==='demo')warnings.unshift('Demo reviews from local Starfall commits. No GitHub connection.')
      }
      const people=view==='commits'?commitAuthors:authors
      find('#rv-authors').innerHTML=[...people].sort().map(name=>'<option value="'+esc(name)+'"></option>').join('')
      list()
      if(!rows.length)queue.innerHTML=note(warnings.length&&!source?'Could not load the queue.':view==='commits'?'No matching commits.':'No matching pull requests.')+
        (source?control('reset','Clear filters'):'')
      if(more)queue.insertAdjacentHTML('beforeend',control('more','Load more'))
      footer.dataset.next=String(page+1)
      footer.innerHTML='<strong>'+rows.length+(total>rows.length?' of '+total:'')+(view==='pulls'?' pull request':' commit')+(Math.max(total,rows.length)===1?'':'s')+'</strong>'+
        [...new Set(warnings)].map(w=>'<div>'+esc(w)+'</div>').join('')
      find('.rv-live').textContent=view==='pulls'?'Checked '+new Date().toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'}):getStatus().sha.slice(0,8)
      if(quiet||append)return
      let choice
      if(initial?.id)choice=rows.find(c=>c.sha?.startsWith(initial.id)||initial.id.startsWith(c.sha))||{sha:initial.id}
      if(initial?.number){
        choice=rows.find(r=>r.number===initial.number&&r.repo===initial.repo)||
          {number:initial.number,repo:initial.repo,source:initial.source||'github'}
      }
      if(initial?.preferred)preferred=initial.preferred
      if(choice||(!mobile()&&rows.length))await choose(choice||rows[0],initial?.anchor)
    }catch(error){
      if(serial===generation&&!quiet)queue.innerHTML=note(error.message)+control('refresh','Retry')
    }finally{if(serial===generation)loadingList=false}
  }
  async function choose(row,requested,loaded){
    if(!row||!proceed())return
    const id=++detailId
    fileId++;selected=row;details=null;focused=-1;anchor=null;diffView=null
    root.classList.add('rv-chosen')
    const work=find('.rv-work')
    if(!obsolete)find('.rv-notice').hidden=true
    work.innerHTML=loading('Reading changes…')+control('back','Back to list')
    listHighlight()
    try{
      const data=loaded||(row.number?await request('pull',{repo:row.repo,number:row.number,source:row.source}):await request('commit',{id:row.sha}))
      if(id!==detailId)return
      details=data
      if(row.source==='demo')data.comments=demoNotes()
      fileQuery=''
      readViewed()
      if(!row.number)selected={...row,sha:data.sha}
      else selected={...row,...data.pull}
      listHighlight()
      const p=data.pull
      const [title,...rest]=p?[p.title]:data.message.split('\n')
      const description=(p?data.body:rest.join('\n')).trim()
      const head=p?chip(p)+'<span>#'+p.number+'</span>':'<code>'+esc(short(data.sha))+'</code>'
      const by=avatar((p||data).author,p?.avatarId)+esc((p||data).author||'Unknown')+' · '+date((p||data).date)
      const context=p?esc(row.repo)+' · '+esc(data.head)+' → '+esc(data.base):'Parent '+esc(short(data.parent)||'—')
      const files=data.files
      const sum=k=>files.reduce((n,f)=>n+f[k],0)
      work.innerHTML='<div class="rv-summary"><div class="rv-summary-top">'+control('back','List','arrow-left')+head+
        '<span class="clip">'+by+'</span><div class="spacer"></div>'+
        (localRevision()&&localRevision()!==getStatus().sha?control('browse','Browse '+short(localRevision())):'')+
        control('copy','Copy link','link')+(p?link(p.url):'')+'</div>'+
        '<h2>'+esc(title)+'</h2><div class="rv-branch">'+context+'</div>'+
        (description?'<details><summary>Description</summary><div>'+esc(description)+'</div></details>':'')+
        (p?'<details class="rv-comments"><summary></summary><div class="rv-comment-list"></div></details>':'')+
        (data.truncated?'<small class="rv-warn">Some files or patches are incomplete.</small>':'')+
        (row.source==='demo'?'<div class="rv-demo">Demo · Use + on a line to try comments in this tab only.'+control('clear-notes','Clear demo comments')+'</div>':'')+
        (p&&row.source==='github'&&!data.canComment?'<small class="rv-warn">Read-only review · '+esc(githubSetup)+'</small>':'')+
        '</div><div class="rv-filesbar">'+control('toggle-files','<span>'+files.length+(files.length===1?' file':' files')+'</span>','list-tree')+
        '<span class="rv-green">+'+sum('additions')+'</span><span class="rv-red">−'+sum('deletions')+'</span>'+
        '<div class="spacer"></div>'+(p&&files.length?control('viewed','Viewed')+control('unread','Next unread'):'')+
        '<span class="rv-counter"></span>'+control('prev','','arrow-up')+control('next','','arrow-down')+'</div>'+
        '<div class="rv-main"><div class="rv-files">'+
        (files.length>4?'<input id="rv-findfile" type="search" placeholder="Filter files" aria-label="Filter changed files">':'')+
        '<div class="rv-filelist"></div></div><div class="rv-diff"></div></div>'
      const search=find('#rv-findfile')
      if(search){
        search.oninput=()=>{fileQuery=search.value.trim().toLowerCase();renderFiles()}
        search.onkeydown=e=>{
          if(e.key==='Enter'){
            const first=find('[data-rvfile]')
            if(first)void showFile(+first.dataset.rvfile)
          }
        }
      }
      find('[data-rv="prev"]').title='Previous file (K)'
      find('[data-rv="next"]').title='Next file (J)'
      renderFiles()
      let chosen=files.findIndex(f=>f.path===(preferred||path)||f.previousPath&&(f.previousPath===(preferred||path)))
      if(chosen<0)chosen=files.findIndex(f=>f.path.endsWith('.cs')&&!viewed.has(f.path))
      if(chosen<0)chosen=files.findIndex(f=>!viewed.has(f.path))
      const matching=files[chosen]?.path===preferred&&(!requested?.head||requested.head===data.headSha)
      if(requested&&!matching){
        const notice=find('.rv-notice')
        notice.hidden=false
        notice.textContent='The linked diff has changed. Showing the current revision without a line selection.'
      }
      preferred=''
      if(files.length)await showFile(Math.max(0,chosen),matching?requested:null)
      else{
        find('.rv-main').classList.add('rv-collapsed')
        find('.rv-diff').innerHTML=note(data.truncated?description||'Files unavailable.':'No files changed.')
        setLink()
      }
    }catch(error){if(id===detailId)work.innerHTML=note(error.message)+control('back','Back to list')+control('retry','Retry')}
  }
  function listHighlight(){
    for(const b of many('[data-row]'))b.classList.toggle('rv-current',!!selectedRow(rows[b.dataset.row]))
    find('.rv-row.rv-current')?.scrollIntoView({block:'nearest'})
  }
  function renderFiles(){
    const pathIndices=new Map()
    details.files.forEach((file,index)=>{if(file.previousPath)pathIndices.set(file.previousPath,index)})
    details.files.forEach((file,index)=>pathIndices.set(file.path,index))
    const counts=new Map()
    const comments=details.comments||[]
    commentFiles=new Map()
    for(const comment of comments){
      const index=pathIndices.get(comment.path)
      if(index==null)continue
      commentFiles.set(comment,index)
      counts.set(index,(counts.get(index)||0)+1)
    }
    const list=find('.rv-comments')
    if(list){
      list.querySelector('summary').textContent=comments.length+' inline '+(comments.length===1?'comment':'comments')
      list.querySelector('.rv-comment-list').innerHTML=comments.map((c,i)=>{
        const location=esc(c.path||'File unavailable')+(c.fileLevel?' · File comment':
          c.outdated||!c.line?' · Outdated'+(c.originalLine?' line '+esc(c.originalLine):''):' · Line '+esc(c.line))
        const author=avatar(c.author,c.avatarId)+esc(c.author||'GitHub user')
        if(!commentFiles.has(c)) return '<article class="rv-comment-unmatched"><strong>'+location+'</strong><small>'+author+
          ' · File outside this diff</small><p>'+esc(c.body)+'</p>'+link(c.url)+'</article>'
        return '<button type="button" data-rvcomment="'+i+'"><strong>'+location+'</strong><small>'+author+
          ' · '+esc((c.body||'').slice(0,150))+'</small></button>'
      }).join('')||note('No inline comments.')
    }
    find('.rv-filelist').innerHTML=details.files.map((f,i)=>{
      if(fileQuery&&!f.path.toLowerCase().includes(fileQuery))return ''
      const label=base(f.path)
      return '<button data-rvfile="'+i+'" title="'+esc(f.path)+'"><span class="rv-mark rv-'+esc(f.status)+'">'+esc(f.status[0].toUpperCase())+
        '</span><div><strong>'+esc(label)+'</strong><small>'+esc(f.path.slice(0,-label.length))+'</small></div>'+
        (counts.has(i)?'<b title="'+counts.get(i)+' inline comments">'+counts.get(i)+'</b>':'')+'</button>'
    }).join('')||note('No matching files.')
    const clear=find('[data-rv="clear-notes"]')
    if(clear)clear.hidden=!details.comments.length
    markFile()
  }
  function commentsForFile(index){
    return (details?.comments||[]).filter(comment=>commentFiles.get(comment)===index)
  }
  async function findComment(comment){
    const data=details
    const index=commentFiles.get(comment)
    if(index==null)return
    if(index!==focused||!diffView)await showFile(index)
    if(details===data&&index===focused)diffView?.revealComment(comment)
  }
  function markFile(){
    for(const el of many('[data-rvfile]')){
      el.classList.toggle('rv-current',+el.dataset.rvfile===focused)
      el.classList.toggle('rv-read',viewed.has(details.files[+el.dataset.rvfile].path))
    }
    const toggle=find('[data-rv="viewed"]')
    if(toggle){
      const checked=viewed.has(details.files[focused]?.path)
      toggle.disabled=focused<0
      toggle.setAttribute('aria-pressed',checked)
      toggle.textContent=(checked?'✓ ':'')+'Viewed '+viewed.size+'/'+details.files.length
      toggle.title='Mark file as viewed in this browser (V)'
      find('[data-rv="unread"]').disabled=!details.files.some((f,i)=>i!==focused&&!viewed.has(f.path))
    }
    find('[data-rv="prev"]').disabled=focused<=0
    find('[data-rv="next"]').disabled=focused<0||focused>=details.files.length-1
    find('.rv-counter').textContent=focused<0?'':(focused+1)+' / '+details.files.length
  }
  async function showFile(i,position){
    if(!details?.files[i]||!proceed())return
    if(fileQuery&&!details.files[i].path.toLowerCase().includes(fileQuery)){
      find('#rv-findfile').value=fileQuery=''
      renderFiles()
    }
    const seq=++fileId
    const row=selected, data=details
    const dest=find('.rv-diff')
    diffView=null
    anchor=null
    focused=i;markFile();setLink()
    find('[data-rvfile="'+i+'"]')?.scrollIntoView({block:'nearest'})
    if(filesOverlay())find('.rv-main').classList.remove('rv-expanded')
    dest.innerHTML=loading('Loading diff…')
    try{
      let file=data.files[i]
      const path=file.path
      if(!file.patch&&!file.binary&&row.source!=='github'){
        file=await request(row.number?'pull/file':'commit/file',row.number?
          {repo:row.repo,number:row.number,head:data.headSha,path}:{id:data.sha,path})
        if(seq!==fileId)return
        data.files[i]=file
      }
      const revision=localRevision()
      const csharp=/\.cs$/i.test(path)
      const canOpen=revision&&!file.binary&&file.status!=='removed'&&
        (!csharp||revision!==getStatus().sha||getStatus().files.includes(path))
      const onOpen=canOpen?line=>browse(line):null
      const current=()=>active()&&!obsolete&&seq===fileId&&dest.isConnected
      const navigation=canOpen&&csharp&&file.patch&&!getStatus().stats.textOnly
        ?reviewNavigation({params:revisionParams(revision,row),path,current,request,getStatus,
            jump:hit=>browse(null,hit),esc,icon,snippet}):null
      const submitComment=async (input,reply=false)=>{
        let c
        if(row.source==='demo'){
          c={...input,author:'You · Demo',date:new Date().toISOString()}
          try{sessionStorage.setItem(notesKey(),JSON.stringify([...data.comments,c]))}
          catch{throw Error('This tab could not store demo comments. Check browser storage.')}
        }else{
          if(blockedAccount===data)throw Error('The GitHub account changed. Refresh this review before publishing comments.')
          c=await request(reply?'pull/reply':'pull/comment',{repo:row.repo,number:row.number},
            {...input,head:data.headSha,accountId:data.accountId})
        }
        data.comments.push(c)
        if(seq===fileId){renderFiles();if(!obsolete)find('.rv-notice').hidden=true}
        return c
      }
      const demo=row.source==='demo'
      const github=row.source==='github'&&data.canComment
      function onSelect(line,side){
        if(seq!==fileId)return
        anchor={line,side,head:data.headSha}
        setLink()
      }
      const canComment=(demo||data.canComment)&&!file.truncated&&!file.binary
      const commentHint=canComment?null:
        !row.number?'This is a commit diff. Open the pull request in Pull requests to comment on its changed lines.':
        row.source==='git'?'Read-only Git refs. '+githubSetup+' Then refresh the PR.':
        !data.canComment?githubSetup+' Locked PRs do not accept comments.':
        file.binary?'Binary files do not support new line comments.':
        'This patch is incomplete. Open the PR on GitHub to start a new line comment.'
      const draftStore=github?githubDrafts({repo:row.repo,number:row.number,head:data.headSha,path,accountId:data.accountId}):null
      diffView=renderDiff(dest,{file,comments:commentsForFile(i),canComment,commentHint,onOpen,navigation,
        onComment:submitComment,onReply:github?input=>submitComment(input,true):null,draftStore,
        reviewer:github?{login:data.reviewer,avatarId:data.reviewerAvatarId}:null,
        demo,onSelect,focusLine:position?.line,focusSide:position?.side})
      if(commentHint&&!demo&&/^https:\/\/github\.com\//.test(data.pull?.url)){
        const files=document.createElement('a')
        files.textContent='Files changed on GitHub ↗'
        files.href=data.pull.url+'/files'
        files.target='_blank'
        files.rel='noopener noreferrer'
        dest.querySelector('.rd-comment-hint span')?.append(' ',files)
      }
    }catch(error){
      if(seq===fileId)dest.innerHTML=note(error.message)+control('retry-file','Retry')
    }
  }
  async function open(next='pulls',initial={}){
    if(!getStatus()?.sha||!proceed())return
    if(!active()){
      lastHash=location.hash
      root.showModal()
      refreshTimer=setInterval(()=>{
        if(view==='pulls'&&!loadingList&&rows.length<=30&&!obsolete&&!document.hidden&&!root.querySelector('input:focus'))
          void load({quiet:true})
      },90000)
    }
    const serial=++generation
    clearTimeout(timer)
    view=next;path=initial.path||'';preferred=initial.preferred||''
    if(initial.number){state='all';author=query=''}
    if(initial.id)commitAuthor=commitQuery=''
    shell()
    try{
      config??=await request('reviews')
      if(serial!==generation)return
      if(!config.repositories.includes(repo))repo=config.repositories.length===1?config.repositories[0]:''
      if(initial.repo&&config.repositories.includes(initial.repo))repo=initial.repo
      filters()
      await load({initial})
    }catch(error){if(serial===generation)find('.rv-work').innerHTML=note(error.message)}
  }
  async function refreshPull(background=false){
    const row=selected,data=details
    if(refreshing===data||obsolete)return
    refreshing=data
    const initialComments=new Set(data.comments||[])
    const notice=find('.rv-notice'),live=find('.rv-live')
    const current=()=>details===data&&active()&&!obsolete
    live.textContent='Refreshing comments…'
    try{
      const fresh=await request('pull',{repo:row.repo,number:row.number,source:row.source})
      if(!current())return
      const sameAccount=fresh.accountId===data.accountId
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
        fresh.pull.title===data.pull.title&&fresh.pull.state===data.pull.state&&fresh.pull.draft===data.pull.draft&&
        fresh.body===data.body&&fresh.base===data.base&&fresh.head===data.head&&
        fresh.files.length===data.files.length&&fresh.files.every((file,index)=>
          ['path','previousPath','status','patch','truncated','binary'].every(key=>file[key]===data.files[index][key]))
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
        if(background||dirty()){
          notice.hidden=false
          notice.textContent=dirty()?'This PR changed. Copy or cancel your draft before refreshing the review.':
            'This PR changed. Refresh to load the latest revision.'
          live.textContent='Review changed'
          return
        }
        preferred=data.files[focused]?.path||''
        await choose(row,anchor,fresh)
      }else{
        data.comments=comments
        selected={...row,...fresh.pull}
        renderFiles()
        diffView?.updateComments(commentsForFile(focused))
        live.textContent='Comments refreshed'
      }
      if(!background&&active())void load({quiet:true,refresh:true})
    }catch(error){
      if(!current())return
      live.textContent='Refresh failed'
      notice.hidden=false
      notice.textContent=error.message
    }finally{
      if(refreshing===data)refreshing=null
    }
  }
  async function fromLink(hash){
    const pr=Number(hash.get('pr')),preferred=hash.get('diff')
    const line=Number(hash.get('diffLine')),side=hash.get('diffSide')
    const anchor=Number.isSafeInteger(line)&&line>0&&['LEFT','RIGHT'].includes(side)?{line,side,head:hash.get('diffHead')}:null
    if(Number.isInteger(pr)&&pr>0)await open('pulls',{number:pr,repo:hash.get('repo'),source:hash.get('source'),preferred,anchor})
    else if(hash.get('commit'))await open('commits',{id:hash.get('commit'),preferred,anchor})
  }
  root.addEventListener('click',async event=>{
    const b=event.target.closest('button')
    if(!b)return
    if(b.dataset.row!=null)return choose(rows[+b.dataset.row])
    if(b.dataset.rvfile!=null)return showFile(+b.dataset.rvfile)
    if(b.dataset.rvcomment!=null)return findComment(details?.comments?.[+b.dataset.rvcomment])
    const action=b.dataset.rv
    if(!action)return
    if(action==='copy'){
      try{await navigator.clipboard.writeText(location.href);b.textContent='Copied'}catch{b.textContent='Copy failed'}
      setTimeout(()=>{if(b.isConnected)b.innerHTML=icon('link')+'Copy link'},1500)
      return
    }
    if(action==='refresh'&&selected?.source==='github'&&details?.pull){
      clearTimeout(timer)
      return refreshPull()
    }
    if(!proceed())return
    clearTimeout(timer)
    readFilters()
    if(Object.hasOwn(states,action)){state=action;markFilters();return load()}
    switch(action){
      case 'close':return close()
      case 'back':return root.classList.remove('rv-chosen')
      case 'pulls':case 'commits':return open(action)
      case 'file-history':return open('commits',{path:currentPath(),preferred:currentPath()})
      case 'all-history':return open('commits')
      case 'reset':
        if(view==='commits')commitAuthor=commitQuery=''
        else {state='all';query=author=''}
        filters()
        return load()
      case 'more':if(!loadingList)return load({append:true});break
      case 'refresh':
        return config?load({refresh:true,initial:{...selected,id:selected?.sha,preferred:details?.files[focused]?.path,anchor}}):open(view)
      case 'retry':return choose(selected)
      case 'retry-file':return showFile(focused)
      case 'browse':return browse()
      case 'clear-notes':
        if(selected?.source==='demo'){
          sessionStorage.removeItem(notesKey())
          details.comments=[]
          renderFiles()
          return showFile(focused,anchor)
        }
        return
      case 'viewed':return toggleViewed()
      case 'unread':
        for(let k=1;k<details.files.length;k++){
          const i=(focused+k)%details.files.length
          if(!viewed.has(details.files[i].path))return showFile(i)
        }
        return
      case 'prev':return showFile(focused-1)
      case 'next':return showFile(focused+1)
      case 'toggle-files':return find('.rv-main').classList.toggle(filesOverlay()?'rv-expanded':'rv-collapsed')
    }
  })
  root.addEventListener('keydown',event=>{
    if(event.target.closest('textarea,input,select')||event.ctrlKey||event.metaKey||event.altKey)return
    if(event.code==='KeyV'&&!event.repeat)toggleViewed()
    if(event.code==='KeyJ'||event.code==='KeyK'){
      event.preventDefault()
      void showFile(focused+(event.code==='KeyJ'?1:-1))
    }
  })
  function monitor(stats){
    const live=find('.rv-live')
    if(!live||view!=='pulls'||!stats)return
    live.title=''
    if(stats.building)live.textContent='Indexing '+short(stats.target)+' · '+stats.progress+'%'
    else if(stats.error||stats.failed){live.textContent='Monitor issue';live.title=stats.error||stats.failed}
    else if(stats.interval&&stats.checked)live.textContent=(stats.source==='git'?'Git refs · ':'Origin · ')+stats.open+(stats.open>=100?'+':'')+' open · '+stats.interval+'s'
    else if(stats.ready&&stats.target===details?.headSha)live.textContent=short(stats.target)+' indexed'
  }
  return {open,active,outdated,fromLink,monitor}
}
