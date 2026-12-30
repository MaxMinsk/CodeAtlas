import {indexHealth,agentActivity,indexSummary,milliseconds} from './backend-panels.js'
import {projectMenu} from './projects.js'
import {desktop} from './desktop.js'
import {readRepositorySetting} from './repository-settings.js'
import {bindTypeHints,installHover} from './hover.js'
import {createFileFind} from './file-find.js'
import {editorKeys,shortcut} from './editor-keys.js'
import {createReviews} from './reviews.js'
import {workspaceNav} from './workspace-nav.js'
import {codeDiscussions} from './local-discussions.js'
import {localReview} from './local-review.js'
import {checkoutPull} from './checkout-pull.js'
import {assemblyBrowser} from './assembly-browser.js'
import {assemblyPreferences,assemblySettings} from './assembly-preferences.js'
import {indexLabel} from './review-navigation.js'
import {addLineActions,githubFileLink,placeMenu,selectedCode} from './line-menu.js'
const $ = s => document.querySelector(s)
const $$ = s => [...document.querySelectorAll(s)]
const esc = text => String(text).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
const icon = (name,cls='') => `<svg class="${cls}" aria-hidden="true"><use href="/icons.svg#${name}"/></svg>`
const btn = (action, title, img, text='', cls='') => `<button data-action="${action}" class="${cls}" title="${esc(shortcut(title))}">${img?icon(img):''}${text}</button>`
const cs = '<b class="cs">C#</b>'
const isCs = path => /\.cs$/i.test(path)
const isMarkdown=path=>/\.(md|markdown)$/i.test(path)
function firstDocument(paths){
  return paths.find(p=>/^readme\.(md|markdown)$/i.test(p))||
    paths.find(p=>/^(?:docs\/)?index\.(md|markdown)$/i.test(p))||
    paths.find(isMarkdown)||paths[0]
}
const isJson=path=>/\.(json|asmdef|asmref)$/i.test(path)
const fileIcon = path => isCs(path)?cs:isMarkdown(path)?icon('book-open'):icon(isJson(path)?'braces':'text')
const badge = kind => kind==='File'?cs:`<b class="badge ${kind}">${kind[0]}</b>`
const spacer = '<div class="spacer"></div>'
const base = path => path.split('/').pop()
const shortName = path => base(path).replace(/\.cs$/,'')
const pathOf = name => status.files.find(p=>base(p)===name)
const panel = $('#results'), code = $('#code'), dialog = $('#overlay'), popup = $('#popup')
const compact = () => innerWidth<=759
const options = {}
try{
  const saved=JSON.parse(localStorage.atlasOptions||'{}')
  if(Number.isInteger(saved?.size))options.size=Math.min(22,Math.max(11,saved.size))
  for(const key of ['wrap','blame'])if(typeof saved?.[key]==='boolean')options[key]=saved[key]
}catch{/* Storage may be blocked or contain settings from a previous version. */}
const routeParams=new URLSearchParams(location.search)
const revision=routeParams.get('revision')
const revisionBranch=revision?routeParams.get('branch'):null
const returnHash=new URLSearchParams((routeParams.get('back')||'').replace(/^#/,'')).toString()
const returnRoute=new URLSearchParams(returnHash)
const reviewNumber=Number(returnRoute.get('pr'))
const reviewLabel=revision&&!revisionBranch&&Number.isSafeInteger(reviewNumber)&&reviewNumber>0?
  'PR #'+reviewNumber+(routeParams.get('prHead')?' · '+routeParams.get('prHead'):' · '+revision.slice(0,8)):null
let reopenBranches=!revision&&routeParams.get('branches')==='1'
if(reopenBranches){
  const url=new URL(location.href)
  url.searchParams.delete('branches')
  history.replaceState(null,'',url)
}
let expired=false
if(revision){
  const back=$('#reviewBack')
  back.hidden=false
  back.href='/#'+returnHash
  back.title=revisionBranch?'Return to the main index':'Return to the main index and review'
  if(revisionBranch)back.textContent='← Back'
  document.body.classList.add('revision')
}
const mdPreview=$('#mdPreview')
let unmountMarkdown,mdAnchor='',viewGeneration=0
const previewing=()=>!mdPreview.hidden
async function loadDocumentPaths(sha){
  try{
    const paths=await api('documents',{sha})
    if(sha!==status?.sha)return
    const existing=new Set(status.files)
    for(const path of paths)if(!existing.has(path))status.files.push(path)
    if(!paths.length)return
    buildTree()
    renderSide()
  }catch{console.warn('[CodeAtlas] Could not load Markdown and assembly file paths')}
}
function resetPreview(){
  viewGeneration++
  unmountMarkdown?.()
  unmountMarkdown=null
  mdPreview.replaceChildren()
  mdPreview.hidden=true
  mdAnchor=''
  code.hidden=$('#marks').hidden=false
}
async function previewMarkdown(hit={}){
  if(!isMarkdown(file?.path))return
  fileFind.close()
  resetPreview()
  const generation=viewGeneration,doc=file
  mdAnchor=hit.anchor||''
  code.hidden=$('#marks').hidden=true
  mdPreview.hidden=false
  mdPreview.textContent='Rendering Markdown…'
  renderPath()
  updateLocation()
  try{
    const {mountMarkdown}=await import('./markdown.js')
    if(generation!==viewGeneration||file!==doc)return
    unmountMarkdown=mountMarkdown(mdPreview,{
      path:doc.path,sha:status.sha,text:doc.lines.join('\n'),anchor:mdAnchor,toast,
      openLink:({path,line,anchor})=>openFile({file:path,line,anchor,source:!!line})
    })
    mdPreview.scrollTop=hit.scroll??0
  }catch(error){
    if(generation!==viewGeneration)return
    console.warn('[CodeAtlas] Markdown rendering unavailable',error)
    showSource()
    toast('Preview unavailable. Showing Markdown source.')
  }
}
function showSource(){
  if(!previewing())return
  resetPreview()
  updateLocation()
  renderCode()
  reveal(true)
  loadBlame()
}
const closed = new Set()
let treeRoot
function buildTree(resetFolds=false){
  treeRoot={folders:new Map(),files:[]}
  status.files.forEach((path,i)=>{
    const parts=path.split('/')
    parts.pop()
    let node=treeRoot,key=''
    for(const name of parts){
      key+=name+'/'
      if(!node.folders.has(name)){
        node.folders.set(name,{folders:new Map(),files:[],key})
        if(resetFolds&&(status.files.length>100||status.stats.demo&&name==='World'))closed.add(key)
      }
      node=node.folders.get(name)
    }
    // Keep the assembly boundary visible above long lists of C# sources.
    if(/\.(asmdef|asmref)$/i.test(path))node.files.unshift(i)
    else node.files.push(i)
  })
}
const folds = new Set()
const documents = new Map(), symbols = new Map()
let status, file, tabs=[], mode='solution', visible=!compact(), line=1, endLine=0, col=1, selected=null
let result, kind='usages', resultIndex=-1, pinnedCommit='', blame=options.blame??(innerWidth>=1150)
let visits=[], pos=-1, request=0, scope='all', suggestions=[], choice=0, timer, searchSerial=0
const labels = {usages:'Find Usages',implementations:'Implementations',calls:'Outgoing Calls'}
const actions = {}
const handlers = {}
const fileFind=createFileFind({code,getFile:()=>file,cursor:()=>({line,col}),showSource,
  visit(n,c){
    setPosition(n,c,false)
    if(folds.size&&!code.querySelector('[data-line="'+n+'"]')){
      const ends=foldBlocks(file.lines)
      for(const start of folds)if(start<n-1&&ends[start]>=n-1)folds.delete(start)
      renderCode()
    }else highlight()
  }
})
const nav=workspaceNav(icon)
const pull=checkoutPull({modal,dialog,esc,toast,revision,revisionBranch,getStatus:()=>status})
const discussions=codeDiscussions({code,esc,getStatus:()=>status,toast})
const local=localReview({nav,onDiscussions:discussions.refresh,icon,esc,getStatus:()=>status,onCheckout:pull.update})
const reviews=createReviews({getStatus:()=>status,currentPath:()=>file?.path,openFile,toast,icon,esc,snippet,chooseReviewAccount,branches,search,
  nav,assemblies:showAssemblies})
const keys = {'Pull requests':'Alt 9','Next / previous file in review':'J / K','Mark file viewed locally in PR':'V','Git history':'Alt 8','Search Everywhere':'Ctrl / ⌘ K','Find in File':'Ctrl / ⌘ F','Find in Files':'Ctrl / ⌘ Shift F','Go to Declaration':'Ctrl B','Find Usages':'Alt F7','Go to Implementations':'Ctrl Alt B','Solution':'Alt 1','Assembly graph':'Alt 6','File Structure':'Alt 7','Find Results':'Alt 3','Back / Forward':'Alt ← / →','Toggle Git Blame':'Alt B','Copy Link':'Ctrl Shift L'}
$$('[data-icon]').forEach(el=>el.outerHTML=icon(el.dataset.icon))
const setProjectName=projectMenu({icon,esc})
if(setProjectName)keys['Open or switch projects']='Ctrl / ⌘ O'
keys['Move by line / symbol']='↑ ↓ / ← →'
keys['Line and symbol actions']='Enter / Shift F10'
for(const el of $$('[title]'))el.title=shortcut(el.title)
$('header .search kbd').textContent=shortcut('Ctrl K')
const symbolHint=shortcut('Click for actions · Ctrl+Click to navigate · Alt+Click for usages')
installHover()
code.classList.toggle('wrapLines',!!options.wrap)
function toast(msg){
  clearTimeout(timer)
  $('#toast').textContent=msg
  $('#toast').hidden=false
  timer=setTimeout(()=>$('#toast').hidden=true,2400)
}
async function api(route, params={},signal) {
  if(status?.sha && !Object.hasOwn(params,'sha')) params.sha=status.sha
  if(revision&&route==='status')params.revision=revision
  const response=await fetch('/api/'+route+'?'+new URLSearchParams(params),{
    cache:'no-store',signal:signal??(route==='status'?AbortSignal.timeout?.(15000):undefined)
  })
  if(response.status===410&&revision){
    expired=true
    closeAssemblies()
    $('#retryIndex').hidden=true
    if(reviews.active())reviews.outdated()
    else{
      $('#startup').hidden=false
      $('#workspace').hidden=true
      const link=revisionBranch?'/?branches=1#'+returnHash:$('#reviewBack').href
      $('#initialStats').innerHTML='<div class="telemetry">This revision is no longer loaded. <a href="'+esc(link)+'">'+
        (revisionBranch?'Choose the branch again':'Reopen it from the review')+'</a></div>'
    }
    throw Error('Review snapshot expired')
  }
  if(response.status===409){if(reviews.active())reviews.outdated();else location.reload();throw Error('Snapshot changed')}
  if(!response.ok && route==='file'){
    if(response.status===413)throw Error('File exceeds the server size limit (--max-kib).')
    if(response.status===415)throw Error('Binary, Git LFS or unsupported text encoding. No text preview available.')
    if(response.status===404)throw Error('File missing or excluded by the repository filters.')
  }
  if(!response.ok) throw Error('Cannot load '+route)
  return response.json()
}
async function cached(cache,key,fn) {
  if(!cache.has(key)){
    if(cache.size>=(cache===symbols?128:16))cache.delete(cache.keys().next().value)
    cache.set(key,fn())
  }
  const task=cache.get(key)
  try { return await task } catch(e){if(cache.get(key)===task)cache.delete(key);throw e}
}
const symbol = id => cached(symbols,id,()=>api('symbol/'+id))
async function documentFor(path){
  if(status.preview) return api('file',{path,blame:false})
  return cached(documents,path,()=>api('file',{path,blame:false}))
}
const semanticReady = () => !!file && status?.ready && !file.pending && !file.plainText
const noLinks = () => toast(file?.plainText?'Symbol navigation is available in C# files':'Symbol links are available after indexing')
const fileState = () => status.stats.error?'Index failed':file.scanned?'Scanned · links pending':'Scan pending'
let pendingBlame
function cancelBlame(){
  if(!pendingBlame)return
  pendingBlame.doc.loading=false
  pendingBlame.controller.abort()
  pendingBlame=null
}
async function loadBlame(){
  const doc=file
  if(pendingBlame?.doc!==doc||!blame||previewing())cancelBlame()
  if(previewing()||!doc||!blame||doc.blameReady||doc.loading)return
  const task=pendingBlame={doc,controller:new AbortController()}
  doc.loading=true
  renderPath()
  try{
    const rows=await api('blame',{path:doc.path},task.controller.signal)
    if(pendingBlame===task){doc.blame=rows;doc.blameReady=true}
  }catch{
    if(!task.controller.signal.aborted)toast('Git blame unavailable for '+base(doc.path))
  }finally{
    if(pendingBlame===task){
      pendingBlame=null
      doc.loading=false
      if(file===doc&&blame&&!previewing())preserveScroll(renderCode)
    }
  }
}

function renderSide(){
  $('aside').hidden=!visible
  $$('nav button').forEach(b=>b.classList.toggle('active',b.dataset.action==='find'?!panel.hidden:visible&&mode===b.dataset.action))
  if(!visible) return
  const graphLink=$('#assemblyGraphLink')
  graphLink.hidden=mode!=='solution'||!status.stats.unityMode
  graphLink.disabled=!status.ready
  graphLink.querySelector('span').textContent=status.stats.unity?.assemblies??''
  const heading={solution:'Solution',structure:'Structure',history:'Git · '+esc(revisionBranch||status.stats.branch)}[mode]
  $('#sideTitle').innerHTML='<strong>'+heading+'</strong>'+spacer+(mode==='solution'?
    btn('locate','Select Opened File','locate-fixed')+btn('collapse','Collapse / Expand All','chevrons-down-up'):'')+btn('hideSide','Hide','minus')
  let html=''
  if(mode==='solution'){
    function walk(node,name,level){
      const key=node.key||'/'
      const indent=level*14+4
      const glyph=level===0?icon('boxes','root'):level===1&&status.stats.demo?icon('box','project'):icon('folder','folder')
      html+=`<button class="row" data-group="${esc(key)}" title="${esc(key)}" style="--indent:${level};padding-left:${indent}px">${icon(closed.has(key)?'chevron-right':'chevron-down','small')}${glyph}<span>${esc(name)}</span></button>`
      if(closed.has(key))return
      for(const [sub,folder] of node.folders)walk(folder,sub,level+1)
      for(const i of node.files){
        const p=status.files[i]
        html+=`<button class="row ${file?.path===p?'sel':''}" style="padding-left:${indent+33}px" title="${esc(p)}" data-file="${i}">${fileIcon(p)}<span>${esc(base(p))}</span></button>`
      }
    }
    walk(treeRoot,status.stats.name,0)
  } else if(mode==='structure'){
    if(file?.plainText)html='<div class="pad muted">File structure is available in C# files.</div>'
    if(file?.pending)html='<div class="pad muted">'+fileState()+'. Structure is available after indexing.</div>'
    file?.members.forEach(({declaration:d},i)=>{
      html+=`<button class="row" title="${esc(d.label)}" data-member="${i}">${badge(d.kind)}<span>${esc(d.label)}</span></button>`
    })
  } else {
    html='<div class="historyTools">'+btn('commits','Browse all commits','git-branch','All commits')+
      btn('fileHistory','History of this file','git-commit-horizontal','This file')+'</div>'+
      status.history.map(c=>`<button data-commit="${esc(c.sha)}" class="commit ${pinnedCommit&&(pinnedCommit.startsWith(c.sha)||c.sha.startsWith(pinnedCommit))?'sel':''}" title="View changes · ${esc(c.message)}"><code>${esc(c.sha)}</code><div>${esc(c.author)} · ${esc(c.date)}</div><p>${esc(c.message)}</p></button>`).join('')
  }
  $('#tree').innerHTML=html
}

function renderTabs(){
  $('#tabs').innerHTML=tabs.map((p,i)=>`<button class="tab ${file.path===p?'active':''}" data-tab="${i}" title="${esc(p)}">${fileIcon(p)}${esc(base(p))}<span class="close" data-close="${i}">${icon('x','small')}</span></button>`).join('')
  $('#tabs .active')?.scrollIntoView({block:'nearest',inline:'nearest'})
  document.title=base(file.path)+' — '+status.stats.name+' · CodeAtlas'
}
function activeMember(){
  return file?.members.filter(m=>m.declaration.line<=line).at(-1)?.declaration
}
function renderPath(){
  if(!file)return
  const d=activeMember()
  const crumb=file.path.split('/').slice(0,-1).map(esc).join(icon('chevron-right','small'))
  const end=(file.members.length?badge(file.members[0].declaration.kind):fileIcon(file.path))+esc(shortName(file.path))
  const method=d && ['Method','Constructor'].includes(d.kind) ? icon('chevron-right','small')+badge(d.kind)+esc(d.text.slice(d.column-1,d.column-1+d.length)):''
  $('#path').innerHTML='<div id="crumbs">'+(crumb?crumb+icon('chevron-right','small'):'')+end+method+'</div>'+spacer+
    (file.pending?'<span class="fileProgress" role="status" title="'+(file.scanned?'This file has been scanned. Symbol navigation and usage counts become available when indexing finishes.':'Syntax highlighting is shown while this file waits to be scanned.')+'">'+fileState()+'</span>':'')+
    (file.assembly&&semanticReady()?btn('assemblies','Explore assembly dependencies · '+file.assembly,'layers','<span class="clip">'+esc(file.assembly)+'</span>','assemblyBtn')+'<i></i>':'')+
    (isMarkdown(file.path)?'<div class="mdMode" role="group" aria-label="Markdown display">'+
      btn('mdPreview','Preview Markdown','book-open','Preview',previewing()?'on':'')+
      btn('mdSource','View source','code-xml','Source',previewing()?'':'on')+'</div>':'')+
    btn('fileFind','Find in file (Ctrl / ⌘ F)','search')+
    '<button id="fileHistory" data-action="fileHistory" title="View file history and compare versions">'+icon('history')+'<span>History</span></button>'+
    btn('blame','Git Blame (Alt+B) · Brighter blue means newer changes in this file','git-commit-horizontal',blame&&file.loading?'Blame…':'Blame',blame&&!previewing()?'on':'')+'<i></i>'+btn('share',previewing()?'Copy link to document':'Copy link to line (Ctrl+Shift+L)','link')
  $('#location').innerHTML=icon('boxes')+esc(status.stats.name)+icon('chevron-right','small')+(crumb?crumb+icon('chevron-right','small'):'')+fileIcon(file.path)+esc(base(file.path))
  $('#language').textContent=isMarkdown(file.path)?'Markdown':isJson(file.path)?'JSON':file.plainText?'Plain text':'C#'
  $('#cursor').textContent=previewing()?'':line+':'+col
  $('[data-action=back]').disabled=pos<=0
  $('[data-action=next]').disabled=pos>=visits.length-1
}
// Preserve the exact Git text and line numbers, including comments and invalid JSON.
function* jsonTokens(text){
  for(const match of text.matchAll(/\/\/.*|"(?:[^"\\]|\\.)*"(?:\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)){
    const value=match[0],key=value.endsWith(':')&&value.startsWith('"')
    const style=key?'prop':value[0]==='"'?'str':value[0]==='/'?'comment':/^[-\d]/.test(value)?'num':'kw'
    yield {start:match.index,length:key?value.lastIndexOf('"')+1:value.length,style}
  }
}
function highlighted(text,tokens){
  let html='',cursor=0
  if(isJson(file.path))tokens=jsonTokens(text)
  while(text.slice(cursor,cursor+4)==='    '){
    html+='<span class="guide">    </span>'
    cursor+=4
  }
  for(const t of tokens){
    const link=!file.pending&&t.id!=null
    let attrs=link?`data-id="${t.id}" data-col="${t.start+1}"`:''
    if(t.hint)attrs+=` data-type-hint="${t.hint}"`
    else if(link)attrs+=` title="${symbolHint}"`
    html+=esc(text.slice(cursor,t.start))+`<span class="${t.style}" ${attrs}>${esc(text.slice(t.start,t.start+t.length))}</span>`
    cursor=t.start+t.length
  }
  return html+esc(text.slice(cursor))
}
function foldBlocks(lines){
  const stack=[],ends={}
  lines.forEach((s,i)=>{
    if(s.trim()==='{')stack.push(i)
    if(s.trim()==='}'&&stack.length)ends[stack.pop()]=i
  })
  return ends
}
// Rank distinct author timestamps across the entire file. A lone old commit
// must not wash out the differences between recent edits. Folds keep the scale.
function blameScale(rows){
  const times=[...new Set(rows.map(a=>a.authorTime).filter(Number.isFinite))].sort((a,b)=>a-b)
  return new Map(times.map((time,i)=>[time,{
    tone:times.length>1?(i/(times.length-1)).toFixed(4):'0.25',
    date:new Date(time*1000).toISOString().slice(0,19).replace('T',' ')+' UTC'
  }]))
}
function renderCode(){
  let html='', hiddenTo=-1
  const blocks=foldBlocks(file.lines)
  const members=new Map(file.members.map(m=>[m.declaration.line,m]))
  const scale=blame?blameScale(file.blame):null
  let previousCommit
  file.lines.forEach((s,i)=>{
    if(i<=hiddenTo) return
    const a=blame&&file.blame[i], commit=a&&(a.fullSha||a.sha)
    const age=a&&scale.get(a.authorTime)
    const tint=age?` style="--recency:${age.tone}"`:''
    const m=members.get(i+1)
    const indent=s.length-s.trimStart().length
    if(!file.pending && m && !['Field','Property','Event'].includes(m.declaration.kind)){
      const usages=m.count+' usage'+(m.count===1?'':'s')
      // Both actions are also in the declaration's keyboard menu. Keep a single tab stop for Code.
      html+=`<div class="lens${age?' annotated':''}"${tint}><span style="width:calc(${indent}ch + ${blame?'var(--blame)':'0px'});margin-right:-10px"></span><button tabindex="-1" data-lens="${m.declaration.id}">${usages}</button>${m.implementations?`<button tabindex="-1" data-impl="${m.declaration.id}">${m.implementations} implementation${m.implementations>1?'s':''}</button>`:''}</div>`
    }
    const folded=folds.has(i)
    if(folded)hiddenTo=blocks[i]
    html+=`<div class="line" data-line="${i+1}">`
    if(blame){
      const label=a&&commit!==previousCommit?'<span class="clip">'+esc(a.author)+'</span><small>'+esc(a.date)+'</small>':''
      html+=a?`<span class="blame" data-commit="${esc(commit)}" title="${esc(a.author+' · '+(age?.date||a.date)+' · '+a.sha+' · '+a.message)}&#10;Open merged PR or commit · Shift+click for commit only · Right-click to choose"${tint}>${label}</span>`:'<span class="blame"></span>'
      previousCommit=commit
    }
    html+=`<span class="lineno" data-number="${i+1}" title="Select line">${i+1}</span><span class="fold" ${blocks[i]?'data-fold="'+i+'"':''}>${blocks[i]?icon(folded?'chevron-right':'chevron-down'):''}</span>`
    html+='<pre>'+highlighted(s,file.tokens[i]||[])+(folded?' <span class="comment">… }</span>':'')+'</pre></div>'
  })
  code.classList.toggle('lexical',!!file.pending&&!file.scanned)
  bindTypeHints(code,file)
  code.innerHTML=html||'<div class="pad muted">Empty file</div>'
  discussions.render(file)
  highlight()
  fileFind.refresh()
}
function preserveScroll(render){
  const left=code.scrollLeft, top=code.scrollTop
  const topEdge=code.getBoundingClientRect().top
  let start=0,end=code.children.length
  while(start<end){
    const mid=(start+end)>>1
    if(code.children[mid].getBoundingClientRect().bottom<=topEdge)start=mid+1
    else end=mid
  }
  const row=code.children[start]
  const anchor=row?.dataset.line?row:row?.nextElementSibling
  const previous=anchor?.getBoundingClientRect().top
  render()
  const updated=anchor?.dataset.line&&code.querySelector('[data-line="'+anchor.dataset.line+'"]')
  code.scrollTop=updated?code.scrollTop+updated.getBoundingClientRect().top-previous:top
  code.scrollLeft=left
}
function highlight(){
  $$('#code .focus,#code .related,#code .current,#code .linked-line').forEach(el=>el.classList.remove('focus','related','current','linked-line'))
  const current=code.querySelector(`[data-line="${line}"]`)
  current?.classList.add('current')
  if(endLine){
    for(let row=current;row;row=row.nextElementSibling){
      if(!row.dataset.line)continue
      if(+row.dataset.line>endLine)break
      row.classList.add('linked-line')
    }
  }
  const matches=selected==null?[]:$$('#code [data-id="'+selected+'"]')
  for(const node of matches)node.classList.add(current?.contains(node)&&+node.dataset.col===col?'focus':'related')
  $('#marks').innerHTML=file.lines.length?[...new Set([line,...matches.map(n=>+n.closest('.line').dataset.line)])].map(n=>`<span style="top:${(n-1)/file.lines.length*100}%" class="${n===line?'here':''}" data-number="${n}"></span>`).join(''):''
  renderPath()
  announcePosition()
}
function announcePosition(){
  if(document.activeElement!==code||!file)return
  const focus=code.querySelector('.current .focus')
  const type=focus?.classList[0]
  const detail=focus?[{prop:'property',param:'parameter'}[type]||type,focus.textContent].join(' '):
    file.lines[line-1]?.trim().slice(0,160)||'Blank line'
  $('#editorPosition').textContent=base(file.path)+', line '+line+', column '+col+', '+detail
}
function reveal(center=false){
  const el=code.querySelector('[data-line="'+line+'"]')
  if(!el)return
  if(center){
    // Align the first visible row with the gutter, including any usage counter.
    const top=el.offsetTop-code.clientHeight*.44
    const row=[...code.children].find(child=>child.offsetTop>=top)
    code.scrollTop=top<=10?0:Math.max(0,(row?.offsetTop??top)-4)
  }
  else el.scrollIntoView({block:'nearest'})
  const focus=$('#code .focus')
  if(focus)focus.scrollIntoView({block:'nearest',inline:'nearest'})
}
function remember(){
  if(pos>=0)visits[pos]={file:file.path,line,endLine,column:col,scroll:(previewing()?mdPreview:code).scrollTop,source:!previewing(),results:saveResults()}
}
function setPosition(n,c=1,autoSelect=true,last=0){
  line=Math.max(1,Math.min(n,file.lines.length))
  endLine=Number.isSafeInteger(last)&&last>=line&&n===line?Math.min(last,file.lines.length):0
  col=c
  const tokens=file.pending?[]:file.tokens[line-1]||[]
  selected=tokens.find(t=>t.start+1<=c&&c<=t.start+t.length)?.id??null
  if(autoSelect&&selected===null && c===1){
    const first=tokens.find(t=>t.id!=null)
    if(first){selected=first.id;col=first.start+1}
  }
  updateLocation()
}
function updateLocation(){
  const params=new URLSearchParams({file:file.path})
  if(previewing()){
    if(mdAnchor)params.set('anchor',mdAnchor)
  }else{
    params.set('line',line)
    if(endLine)params.set('endLine',endLine)
    params.set('col',col)
    if(isMarkdown(file.path))params.set('source','1')
  }
  // The review may have opened before the underlying document arrived.
  if(reviews.active())reviews.setEditorHash('#'+params)
  else {
    if(assemblyWorkspace.open)params.set('assemblies',graphName)
    history.replaceState(null,'','#'+params)
  }
}
function expandPath(){
  closed.delete('/')
  let key=''
  for(const part of file.path.split('/').slice(0,-1)){
    key+=part+'/'
    closed.delete(key)
  }
}
async function openFile(hit,record=true,first=false){
  if(!hit.file)return
  const seq=++request
  let data=await documentFor(hit.file)
  if(seq===request&&data.pending&&status.ready)data=await documentFor(hit.file)
  if(seq!==request)return
  if(file&&record)remember()
  fileFind.close()
  if(record){visits.splice(++pos);visits.push(hit)}
  resetPreview()
  if(data!==file)cancelBlame()
  file=data
  if(data.plainText&&!status.files.includes(data.path)){
    status.files.push(data.path)
    buildTree()
  }
  folds.clear()
  if(!tabs.includes(data.path))tabs.push(data.path)
  setPosition(hit.line||1,hit.column||1,true,hit.endLine)
  if(!record&&hit.results)restoreResults(hit.results)
  if(hit.endLine&&endLine!==hit.endLine)toast('The linked lines are outside this file.')
  expandPath()
  if(compact())visible=false
  renderSide()
  renderTabs()
  $('#tree .sel')?.scrollIntoView({block:'nearest'})
  if(isMarkdown(file.path)&&!hit.source&&!(hit.line>1&&hit.source==null))return previewMarkdown(hit)
  renderCode()
  loadBlame()
  code.scrollLeft=0
  if(hit.scroll!=null)code.scrollTop=hit.scroll
  else if(first&&code.scrollHeight-code.clientHeight<160)code.scrollTop=0
  else reveal(true)
}
async function updateOpenFile(){
  const previous=file, seq=request
  const next=await documentFor(previous.path)
  if(file!==previous||request!==seq)return
  if(previous.blameReady){
    next.blame=previous.blame
    next.blameReady=true
  }
  file=next
  setPosition(line,col,false,endLine)
  preserveScroll(renderCode)
  renderSide()
  loadBlame()
}
function jump(step){
  let target=pos+step
  while(visits[target]&&!status.files.includes(visits[target].file))target+=step
  if(!visits[target])return
  remember()
  pos=target
  return openFile(visits[pos],false)
}

function snippet(hit){
  const {text:t,column,length}=hit
  const start=column-1
  return esc(t.slice(0,start).trimStart()).replace(/^return /,'<span class="kw">return </span>')+
    '<mark>'+esc(t.slice(start,start+length))+'</mark>'+esc(t.slice(start+length))
}
// Navigation records keep small pointers, never whole lists of references.
// Symbol IDs are unique within a snapshot, including overloaded methods.
const recentResults=[]
let activeResults,pinnedResults,resultSerial=0
function saveResults(){
  if(!activeResults)return
  activeResults.index=resultIndex
  if(!panel.hidden)activeResults.scroll=$('#hits').scrollTop
  return {key:activeResults.key,index:resultIndex,scroll:activeResults.scroll,hidden:panel.hidden}
}
function restoreResults(record){
  const entry=recentResults.find(r=>r.key===record.key&&r.sha===status.sha)
  if(!entry)return
  resultSerial++
  activeResults=entry
  result=entry.data
  kind=entry.kind
  resultIndex=record.index
  panel.hidden=!!record.hidden
  renderResults()
  $('#hits').scrollTop=record.scroll
}
function renderResultTabs(){
  const tabs=recentResults.map((r,i)=>{
    const active=r===activeResults
    const title=labels[r.kind]+' · '+r.data.signature+' · '+r.data.declaration.file+':'+r.data.declaration.line
    return `<button data-result-tab="${i}" aria-pressed="${active}" title="${esc(title)}">${r===pinnedResults?'◆ ':''}${badge(r.data.kind)}<span class="clip">${esc(r.data.name)}</span><small>${r.data[r.kind].length}</small></button>`
  })
  return '<div id="resultTabs" role="group" aria-label="Recent results">'+tabs.join('')+'</div>'
}
function renderResults(){
  if(!result)return
  const list=result[kind]
  const files=new Set(list.map(h=>h.file)).size
  const description=`${list.length} ${kind==='usages'?'usage':'result'}${list.length===1?'':'s'} in ${files} file${files===1?'':'s'}`
  const pinned=activeResults===pinnedResults
  $('#resultTitle').innerHTML=`<strong>${labels[kind]}</strong><i></i>${renderResultTabs()}<span class="muted">${description}</span>${spacer}`+
    btn('pinResult',pinned?'Unpin results':'Keep these results in the last 8 searches','',pinned?'Unpin':'Pin',pinned?'on':'')+
    btn('origin','Go to declaration · '+result.signature,'locate-fixed')+
    btn('up','Previous result','arrow-up')+btn('down','Next result','arrow-down')+'<i></i>'+btn('maximize','Expand / Restore','maximize-2')+btn('hideResults','Hide results','minus')
  $('#resultTabs [aria-pressed=true]')?.scrollIntoView({block:'nearest',inline:'nearest'})
  $('#hits').innerHTML=list.map((h,i)=>`<button class="item ${i===resultIndex?'sel':''}" data-hit="${i}" title="${esc(h.file+':'+h.line+' · '+h.label)}"><span class="file">${cs}<span class="clip">${esc(base(h.file))}</span><small>:${h.line}</small></span><code>${snippet(h)}</code><span class="caller">${badge(kind==='implementations'?h.kind:'Method')}<span class="clip">${esc(h.label.split('(')[0].split(' ').at(-1))}</span></span></button>`).join('')||
    '<div class="muted empty">No '+labels[kind].toLowerCase().replace('find ','')+' in '+esc(status.stats.name)+'</div>'
  if(resultIndex>=0)$('#hits .sel')?.scrollIntoView({block:'nearest'})
}
async function showResults(id,view='usages'){
  if(!semanticReady())return noLinks()
  if(id==null)return toast('Select a symbol in the editor')
  const serial=++resultSerial,sha=status.sha,seq=request
  const data=await symbol(id)
  if(serial!==resultSerial||sha!==status.sha||request!==seq)return
  saveResults()
  const key=sha+':'+view+':'+id
  let entry=recentResults.find(r=>r.key===key)
  if(!entry){
    if(recentResults.length===8)recentResults.splice(recentResults.findIndex(r=>r!==pinnedResults&&r!==activeResults),1)
    entry={key,sha,kind:view,data,index:-1,scroll:0}
    recentResults.push(entry)
  }
  restoreResults(entry)
  renderSide()
  reveal()
}
async function chooseHit(i){
  if(!result?.[kind].length)return
  resultIndex=(i+result[kind].length)%result[kind].length
  renderResults()
  await openFile(result[kind][resultIndex])
}
async function go(id){
  if(!semanticReady())return noLinks()
  if(id==null)return toast('Select a symbol in the editor')
  const s=await symbol(id)
  if(s.declaration.file===file.path&&line===s.declaration.line&&col===s.declaration.column)
    return showResults(id)
  return openFile(s.declaration)
}

function modal(title,body){
  dialog.innerHTML='<div class="bar"><strong>'+title+'</strong>'+spacer+btn('dismiss','Close','x')+'</div>'+body
  if(!dialog.open)dialog.showModal()
}
let initialMain,branchPanel,lastFetch
function rememberFetch(s,at=s.lastFetchSuccess){
  if(at&&at===lastFetch)return
  const key='atlas.lastFetch.'+s.repositoryKey
  try{
    if(!lastFetch&&s.repositoryKey)lastFetch=readRepositorySetting(s,id=>'atlas.lastFetch.'+id)
    if(at&&s.repositoryKey)localStorage.setItem(key,at)
  }catch{/* Private browsing can disable settings storage. */}
  if(at)lastFetch=at
}
function openUpdatedIndex(){
  if(reviews.active()){
    if(!revision&&reviews.reloadLog('/'+location.hash))return
    reviews.close()
    if(reviews.active())return // An unsaved comment needs a decision first.
  }
  history.replaceState(null,'','/'+location.hash)
  location.reload()
}
function branchUpdates(s){
  if(!s.mainSha)return
  if(s.lastFetchSuccess||lastFetch===undefined)rememberFetch(s)
  const key=s.mainBranch+'@'+s.mainSha
  initialMain??=key
  const changed=revision?key!==initialMain:s.mainSha!==status.sha
  const ready=s.mainReady&&changed&&s.defaultBranch===s.mainBranch
  reviews.update(ready?'Index ready · '+s.mainBranch+' · '+s.mainSha.slice(0,8):'',openUpdatedIndex)
  branchPanel?.(s)
}
function branches(){
  const snapshot=status
  const favoriteKey='atlas.branchFavorites.'+(snapshot.stats.repositoryKey||snapshot.stats.name)
  const entryKey=entry=>(entry.remote?'remote:':'local:')+entry.name
  let viewing=revisionBranch||reviewLabel||snapshot.stats.branch
  let primary=snapshot.stats.defaultBranch||snapshot.stats.mainBranch||snapshot.stats.branch
  let mainSha=snapshot.stats.mainSha||snapshot.sha
  const primaryRef=entry=>entry.name===primary||(primary==='HEAD'&&entry.checkedOut)
  const current=entry=>entry.sha===snapshot.sha && (revision?entry.name===revisionBranch:
    entry.name===viewing||viewing==='HEAD'&&entry.checkedOut)
  let favorites=new Set()
  try{
    const saved=JSON.parse(readRepositorySetting(snapshot.stats,id=>'atlas.branchFavorites.'+id)||'[]')
    if(Array.isArray(saved))favorites=new Set(saved)
  }catch{}
  modal('Branches',`<div class="branches">
    <div class="branchContext">
      <span>Viewing in Code</span><strong class="clip" title="${esc(viewing)}">${esc(viewing)}</strong><code>${snapshot.sha.slice(0,8)}</code>
      <span>CodeAtlas default</span><strong class="clip" data-default></strong><code data-default-sha></code>
      <span>Git checkout</span><strong class="clip" data-checkout>Checking…</strong><code data-checkout-id></code>
    </div>
    <div class="branchFilters">
      <label>${icon('search')}<input type="search" aria-label="Filter branches" aria-keyshortcuts="ArrowDown ArrowUp Enter" placeholder="Search branches" autocomplete="off"></label>
      <select aria-label="Branch type"><option value="">All branches</option><option value="local">Local</option><option value="remote">Remote-tracking</option></select>
      <button type="button" class="branchRefresh" aria-label="Reload local refs" title="Reload local refs without fetching from origin">${icon('refresh-cw')}</button>
    </div>
    <div class="branchFootnote"><span>Preview keeps your Git checkout and CodeAtlas default unchanged.</span><kbd>↑ ↓ · Enter</kbd></div>
    <p class="branchNotice" role="status" hidden></p>
    <div class="branchConfirm" role="group" aria-label="Change default branch" hidden>
      <strong></strong><p></p>
      <div><button type="button" data-cancel>Cancel</button><button type="button" data-apply>Make default</button></div>
    </div>
    <span class="visuallyHidden branchSelection" aria-live="polite"></span>
    <ul class="branchRows" aria-label="Branches"></ul>
    <div class="branchFetch"><span></span><button type="button">${icon('refresh-cw')}Fetch origin</button></div>
  </div>`)
  const root=dialog.querySelector('.branches'), input=root.querySelector('input'), filter=root.querySelector('select')
  const rows=root.querySelector('.branchRows'), notice=root.querySelector('.branchNotice'), refresh=root.querySelector('.branchRefresh')
  const selection=root.querySelector('.branchSelection')
  const fetchOrigin=root.querySelector('.branchFetch button'),fetchTime=root.querySelector('.branchFetch span')
  const confirm=root.querySelector('.branchConfirm'),apply=confirm.querySelector('[data-apply]')
  const fetchAllowed=snapshot.stats.canFetch===true
  fetchOrigin.hidden=!fetchAllowed
  let fetching=false,changing=false,pending,waitingFor
  const active=()=>dialog.open && root.isConnected
  const pinned=entry=>favorites.has(entryKey(entry))
  let entries=[], visibleEntries=[], selectedIndex=0, opening=false
  function showFetch(at,failed){
    const time=Date.parse(at||lastFetch)
    const label=Number.isFinite(time)?'Last successful fetch · '+new Date(time).toLocaleString():'No successful fetch recorded'
    fetchTime.textContent=fetchAllowed?(failed?'Fetch failed · ':'')+label:'Local refs only · Fetch unavailable'
  }
  function panel(s){
    if(!active())return
    if(waitingFor&&s.defaultBranch===waitingFor)waitingFor=null
    const name=waitingFor||s.defaultBranch||s.mainBranch||primary
    const next=s.mainSha||snapshot.sha
    const shown=revisionBranch||reviewLabel||s.branch
    const changed=primary!==name||mainSha!==next||viewing!==shown
    viewing=shown
    const viewed=root.querySelector('.branchContext strong')
    viewed.textContent=viewed.title=viewing
    primary=name;mainSha=next
    const label=root.querySelector('[data-default]')
    label.textContent=label.title=primary
    root.querySelector('[data-default-sha]').textContent=s.mainError?'Failed':
      waitingFor||s.mainBusy||s.mainBranch!==primary?'Indexing…':mainSha.slice(0,8)
    if(!fetching)showFetch(s.lastFetchSuccess,s.autoFetchError)
    if(changed&&entries.length&&!changing)render(visibleEntries[selectedIndex])
  }
  branchPanel=panel
  dialog.addEventListener('close',()=>{if(branchPanel===panel)branchPanel=null},{once:true})
  panel(snapshot.stats)
  async function change(route,params={}){
    const response=await fetch('/api/branches/'+route+'?'+new URLSearchParams(params),{
      method:'POST',cache:'no-store',headers:{'Content-Type':'application/json','X-CodeAtlas-Session':snapshot.stats.serverId},
      body:'{}'
    })
    const data=await response.json().catch(()=>null)
    if(!response.ok||!data)throw Error(data?.error||'Could not update this project. Reopen Branches and try again.')
    return data
  }
  function block(on){
    rows.inert=root.querySelector('.branchFilters').inert=on
    fetchOrigin.disabled=on
  }
  fetchOrigin.onclick=async()=>{
    if(fetching||opening||pending||!fetchAllowed)return
    fetching=true
    block(true)
    fetchTime.textContent='Fetching remote branches from origin…'
    fetchOrigin.setAttribute('aria-busy','true')
    try{
      const result=await change('fetch')
      rememberFetch(snapshot.stats,result.lastFetchSuccess)
      if(!active())return
      showFetch(result.lastFetchSuccess,false)
      await load()
    }catch(error){
      if(active()){
        showFetch(snapshot.stats.lastFetchSuccess,true)
        announce(error.message)
      }
    }finally{
      fetching=false
      block(false)
      fetchOrigin.removeAttribute('aria-busy')
    }
  }
  function cancelDefault(){
    confirm.hidden=true
    block(false)
    pending?.button.focus({preventScroll:true})
    pending=null
  }
  function confirmDefault(entry,button){
    if(changing||fetching||pending)return
    pending={entry,button,expected:primary}
    block(true)
    announce('')
    confirm.querySelector('strong').textContent='Change the CodeAtlas default from '+primary+' to '+entry.name+'?'
    confirm.querySelector('p').textContent=(desktop?'Saved for this project on this computer. ':'Applies until the backend restarts. ')+
      'The index will update in the background. Your checkout and open review will stay in place.'
    confirm.hidden=false
    confirm.querySelector('[data-cancel]').focus()
  }
  confirm.querySelector('[data-cancel]').onclick=cancelDefault
  apply.onclick=async()=>{
    if(!pending||changing)return
    const {entry,expected}=pending
    changing=true
    confirm.querySelector('[data-cancel]').disabled=apply.disabled=true
    try{
      const {branch}=await change('default',{branch:entry.name,remote:entry.remote,id:entry.sha,expected})
      waitingFor=branch
      let persisted=false
      if(desktop){
        try{await desktop.saveDefaultBranch(branch);persisted=true}
        catch{/* The running backend has already switched. Keep the scope explicit. */}
      }
      const message=desktop&&!persisted?'Could not save project settings. '+branch+' is the default only until restart.':
        'Default changed to '+branch+(persisted?'.':' for this session.')
      if(!active()){toast(message);return}
      panel(snapshot.stats)
      render(entry)
      announce(message)
    }catch(error){
      if(active())announce(error.message)
    }finally{
      changing=false
      confirm.querySelector('[data-cancel]').disabled=apply.disabled=false
      cancelDefault()
    }
  }
  function announce(message){
    notice.textContent=message
    notice.hidden=!message
  }
  function highlight(index,keyboard=false){
    rows.children[selectedIndex]?.classList.remove('branchHighlighted')
    selectedIndex=index
    const row=rows.children[index]
    row?.classList.add('branchHighlighted')
    if(keyboard && row){
      selection.textContent=visibleEntries[index].name
      row.scrollIntoView({block:'nearest'})
    }
  }
  function render(keep){
    const query=input.value.trim().toLowerCase()
    visibleEntries=entries.filter(entry=>(!filter.value || entry.remote===(filter.value==='remote'))
      && [entry.name,entry.message,entry.author,entry.sha].some(value=>value.toLowerCase().includes(query)))
      .sort((a,b)=>Number(current(b))-Number(current(a)) || Number(pinned(b))-Number(pinned(a)) ||
        Number(primaryRef(b))-Number(primaryRef(a)) || Number(b.checkedOut)-Number(a.checkedOut))
    rows.innerHTML=visibleEntries.map((entry,index)=>`<li data-branch-index="${index}"${current(entry)?' class="branchCurrent"':''}>
      <div class="branchDetails">
        <div class="branchName"><strong>${esc(entry.name)}</strong>
          ${current(entry)?'<span class="branchState" aria-current="true">Viewing</span>':
            primaryRef(entry)&&entry.sha!==mainSha?'<span class="branchTip">Tip differs from index</span>':
            entry.sha===snapshot.sha?'<span class="branchState">Same tip</span>':''}
          <span class="${entry.remote?'branchRemote':''}">${entry.remote?'Remote-tracking':'Local'}</span></div>
        <div class="branchCommit" title="${esc(entry.message)}">${esc(entry.message)}</div>
        <div class="branchMeta"><code title="${esc(entry.sha)}">${esc(entry.sha.slice(0,8))}</code>${[entry.author,entry.date].filter(Boolean).map(value=>`<span>${esc(value)}</span>`).join('')}</div>
      </div>
      <div class="branchActions">
        ${!snapshot.stats.demo&&!primaryRef(entry)?'<button type="button" data-branch-action="default" title="Make '+esc(entry.name)+' the CodeAtlas default">Make default</button>':''}
        <button type="button" data-branch-action="pin" aria-pressed="${pinned(entry)}" aria-label="Favorite ${esc(entry.name)}" title="${pinned(entry)?'Remove favorite':'Add favorite'}">${pinned(entry)?'★':'☆'}</button>
        <button type="button" data-branch-action="copy" aria-label="Copy commit SHA for ${esc(entry.name)}" title="Copy commit SHA">${icon('copy')}</button>
        <button type="button" data-branch-action="open" aria-label="Open code at ${esc(entry.name)}">${current(entry)?'View code':primaryRef(entry)&&entry.sha===mainSha?(revision?'Return':'Open update'):'Preview'}</button>
      </div>
    </li>`).join('')
    highlight(Math.max(0,visibleEntries.indexOf(keep)))
    announce(visibleEntries.length?'':entries.length?'No branches match your search.':'No branches found.')
  }
  async function load(){
    cancelDefault()
    announce('Loading branches…')
    refresh.disabled=input.disabled=filter.disabled=true
    fetchOrigin.disabled=true
    rows.replaceChildren()
    const checkout=root.querySelector('[data-checkout]')
    checkout.textContent=checkout.title='Checking…'
    root.querySelector('[data-checkout-id]').textContent=''
    try{
      entries=await api('branches')
      if(!active())return
      const head=entries.find(entry=>entry.checkedOut)
      checkout.textContent=checkout.title=head?.name||'No checked-out branch'
      root.querySelector('[data-checkout-id]').textContent=head?.sha.slice(0,8)||''
      render()
    }catch(error){
      checkout.textContent=checkout.title='Unavailable'
      if(active())announce(error.message || 'Could not load branches.')
    }finally{
      refresh.disabled=input.disabled=filter.disabled=false
      fetchOrigin.disabled=false
    }
  }
  input.addEventListener('input',()=>render())
  filter.addEventListener('change',()=>render())
  refresh.addEventListener('click',async()=>{await load();if(active())refresh.focus()})
  input.addEventListener('keydown',event=>{
    if(!visibleEntries.length || opening || event.isComposing)return
    if(event.key==='ArrowUp' || event.key==='ArrowDown'){
      event.preventDefault()
      const offset=event.key==='ArrowDown'?1:-1
      highlight(Math.min(visibleEntries.length-1,Math.max(0,selectedIndex+offset)),true)
    }else if(event.key==='Enter'){
      event.preventDefault()
      void open(visibleEntries[selectedIndex])
    }
  })
  rows.addEventListener('focusin',event=>{
    const row=event.target.closest('[data-branch-index]')
    if(row)highlight(Number(row.dataset.branchIndex))
  })
  rows.addEventListener('click',async event=>{
    const button=event.target.closest('[data-branch-action]')
    if(!button || opening)return
    const entry=visibleEntries[Number(button.closest('li').dataset.branchIndex)]
    switch(button.dataset.branchAction){
      case 'default':return confirmDefault(entry,button)
      case 'pin':{
        const key=entryKey(entry)
        if(!favorites.delete(key))favorites.add(key)
        try{localStorage.setItem(favoriteKey,JSON.stringify([...favorites]))}catch{}
        render(entry)
        rows.children[selectedIndex]?.querySelector('[data-branch-action=pin]').focus()
        break
      }
      case 'copy':
        try{await navigator.clipboard.writeText(entry.sha);announce('Commit SHA copied.')}
        catch{announce('Could not copy the commit SHA.')}
        break
      case 'open':await open(entry)
    }
  })
  async function open(entry){
    if(current(entry)){
      dialog.close()
      closeAssemblies()
      if(reviews.active())reviews.close()
      return
    }
    if(primaryRef(entry)&&entry.sha===mainSha){
      dialog.close()
      openUpdatedIndex()
      return
    }
    opening=true
    const controls=root.querySelectorAll('input,select,button')
    controls.forEach(control=>{control.disabled=true})
    announce('Preparing '+entry.name+'…')
    try{
      const query=new URLSearchParams({sha:snapshot.sha,id:entry.sha,branch:entry.name,remote:entry.remote})
      const response=await fetch('/api/revision?'+query,{
        method:'POST',cache:'no-store',headers:{'Content-Type':'application/json','X-CodeAtlas-Session':snapshot.stats.serverId},
        body:'{}'
      })
      const data=await response.json().catch(()=>null)
      if(!response.ok || data?.sha!==entry.sha)throw Error(data?.error||'Could not open this branch.')
      if(!active())return
      const url=new URL('/',location.origin)
      url.searchParams.set('revision',entry.sha)
      url.searchParams.set('back',revision?returnHash:location.hash.slice(1))
      url.searchParams.set('branch',entry.name)
      if(file?.path && isCs(file.path))url.hash=new URLSearchParams({file:file.path,line,col})
      location.assign(url)
    }catch(error){
      if(active())announce(error.message || 'Could not open this branch.')
    }finally{
      opening=false
      controls.forEach(control=>{control.disabled=false})
    }
  }
  void load().then(()=>{if(active())input.focus()})
}
let reviewSearch,searchRead,workingSearch
function renderSearchScopes(){
  const target=reviewSearch?.snapshot||status
  const labelText=reviewSearch?.label||(reviewLabel?'PR #'+reviewNumber:revisionBranch||target.stats.branch)
  const summary=$('#searchSnapshot')
  if(workingSearch){
    summary.textContent='Changes · Working tree'
    $('#searchScopes').innerHTML='<button class="scope" data-back-code>'+icon('arrow-left')+'Back to Code</button>'+
      '<span class="scope active">Local changes</span>'+spacer+btn('dismiss','Close','x')
    $('#overlay [data-back-code]').onclick=()=>switchSearch(false)
    const input=$('#overlay .query input')
    input.placeholder='Search text in changed files'
    input.setAttribute('aria-label',input.placeholder)
    return
  }
  summary.textContent=labelText+' · '+(reviewSearch?.sha||target.sha).slice(0,8)
  const groups=target.preview?['files']:target.stats.documentsOnly?['all','files','text']:['all','symbols','files','text']
  if(target.preview)scope='files'
  if(!groups.includes(scope))scope='all'
  $('#searchScopes').innerHTML=groups.map(s=>`<button class="scope ${s===scope?'active':''}" data-scope="${s}" aria-pressed="${s===scope}">${s[0].toUpperCase()+s.slice(1)}</button>`).join('')+
    spacer+btn('dismiss','Close','x')
  const label=target.preview?'Search files while indexing':scope==='text'?'Find in Files':'Search Everywhere'
  const input=$('.query input')
  input.placeholder=label
  input.setAttribute('aria-label',label+' · '+scope)
}
function search(mode='all',context=null,initialQuery){
  if(dialog.open)return
  reviewSearch=context
  workingSearch=null
  const query=initialQuery??(!context&&mode==='text'?fileFind.query():'')
  fileFind.close()
  scope=mode
  dialog.innerHTML='<div id="searchSnapshot"></div><div class="bar" role="group" aria-label="Search scope" id="searchScopes"></div>'+
    '<div class="query">'+icon('search')+'<input type="text" role="combobox" aria-autocomplete="list" aria-controls="suggest" aria-expanded="false" autocomplete="off"><kbd>Esc</kbd></div>'+
    '<div id="suggest" role="listbox" aria-label="Search results" hidden></div><div id="searchCount" role="status" aria-atomic="true"></div>'+
    '<button id="searchChanges" hidden>Search local changes '+icon('arrow-right')+'</button>'
  $('#searchChanges').onclick=()=>switchSearch(true)
  if(context)context.snapshot={preview:true,stats:{},pending:true}
  renderSearchScopes()
  dialog.showModal()
  const lifetime=new AbortController()
  let poll
  const input=$('#overlay .query input')
  function releaseSearch(){
    // A queued close event can arrive after Ctrl+K has reopened the dialog.
    if(dialog.open&&input.isConnected)return
    dialog.removeEventListener('close',releaseSearch)
    clearTimeout(poll)
    lifetime.abort()
    if(!dialog.open){reviewSearch=workingSearch=null;searchRead?.abort()}
  }
  dialog.addEventListener('close',releaseSearch)
  input.value=query
  input.focus()
  input.select()
  input.oninput=()=>{
    resetSearch()
    const serial=searchSerial
    searchDebounce=setTimeout(()=>{if(dialog.open&&input.isConnected&&serial===searchSerial)updateSearch()},110)
  }
  if(!context)return updateSearch()
  const live=()=>dialog.open&&input.isConnected&&!lifetime.signal.aborted
  async function check(){
    try{
      const next=await context.status(lifetime.signal)
      if(!live())return
      if(next.stats.error)throw Error('Revision indexing failed. Refresh the review to retry.')
      const waiting=!next.ready&&!next.preview
      if((next.ready||next.preview)&&next.sha!==context.sha)throw Error('Revision changed. Reopen search.')
      const changed=waiting!==!!context.snapshot.pending||!!next.ready!==!!context.snapshot.ready
      context.snapshot={...next,preview:!next.ready,pending:waiting}
      if(changed){
        if(next.ready)scope=mode
        renderSearchScopes()
        void updateSearch()
      }
      if(!next.ready){
        const entry=next.stats.monitor?.items?.find(item=>item.sha===context.sha)
        const progress=entry?.position?'Queue · '+entry.position:'Indexing · '+Math.floor(next.stats.overall||0)+'%'
        $('#searchSnapshot').textContent=context.label+' · '+context.sha.slice(0,8)+' · '+progress
        poll=setTimeout(check,950)
      }
    }catch(error){
      if(!live())return
      context.error=error.message
      context.snapshot.pending=true
      void updateSearch()
    }
  }
  void updateSearch()
  void check()
}
let searchDebounce
function switchSearch(toLocal){
  const input=$('#overlay .query input')
  if(toLocal)workingSearch={query:input.value,scope}
  else{
    input.value=workingSearch.query
    scope=workingSearch.scope
    workingSearch=null
  }
  renderSearchScopes()
  input.focus()
  input.select()
  void updateSearch()
}
function resetSearch(){
  searchRead?.abort()
  searchSerial++
  clearTimeout(searchDebounce)
  suggestions=[]
  choice=0
  const input=$('#overlay .query input')
  input.removeAttribute('aria-activedescendant')
  input.setAttribute('aria-expanded','false')
  $('#suggest').hidden=true
  $('#suggest').replaceChildren()
  $('#searchCount').textContent=''
  $('#searchChanges').hidden=true
}
function selectSearchResult(i){
  choice=i
  const item=$('#suggest [data-choice="'+i+'"]')
  $('#suggest .sel')?.classList.remove('sel')
  $('#suggest [aria-selected=true]')?.setAttribute('aria-selected','false')
  item.classList.add('sel')
  item.setAttribute('aria-selected','true')
  $('#overlay .query input').setAttribute('aria-activedescendant',item.id)
  item.scrollIntoView({block:'nearest'})
}
async function updateSearch(){
  resetSearch()
  const serial=searchSerial, input=$('#overlay .query input'), q=input.value
  const current=()=>dialog.open&&input.isConnected&&serial===searchSerial
  let data,localResult
  if(reviewSearch?.snapshot.pending){
    $('#searchCount').textContent=reviewSearch.error||'Preparing this revision… File search will be available first.'
    return
  }
  searchRead=new AbortController()
  try{
    if(workingSearch){
      if(!q.trim()){$('#searchCount').textContent='Search the current contents of changed and untracked files.';return}
      $('#searchCount').textContent='Searching local changes…'
      localResult=await local.search(q,searchRead.signal)
      if(!current())return
      $('#searchSnapshot').textContent='Changes · Working tree · '+localResult.branch+' · '+localResult.head.slice(0,8)
      data=localResult.hits.map(hit=>({...hit,kind:'Text',branch:localResult.branch,head:localResult.head}))
    }else data=reviewSearch?await reviewSearch.results(q,scope,searchRead.signal)
      :await api('search',{q,scope:status.preview?'files':scope})
  }
  catch(error){if(current())$('#searchCount').textContent=error.message;return}
  if(!current())return
  suggestions=data
  const count=$('#searchCount')
  count.textContent=data.length?data.length+' result'+(data.length===1?'':'s')+' · '+(workingSearch?'local changes':scope):
    q.trim()?'No matches':'Start typing to search the codebase'
  if(localResult){
    if(!data.length)count.textContent='No matches in local changes'
    if(localResult.skipped)count.textContent+=' · '+localResult.skipped+' files skipped'
    if(localResult.limited)count.textContent+=' · Partial results'
  }else if(!data.length&&q.trim()&&!reviewSearch&&!reviewLabel&&(!revision||revisionBranch)&&!status.preview&&local.canSearch()){
    count.textContent='No matches in '+$('#searchSnapshot').textContent+'. Local edits are excluded.'
    $('#searchChanges').hidden=false
  }
  if(!data.length)return
  const list=$('#suggest')
  list.innerHTML=data.map((h,i)=>{
    const path=h.file+(h.kind==='File'?'':':'+h.line)
    const title=h.kind==='Text'?h.text.trim():h.label
    return `<div class="item" id="choice-${serial}-${i}" role="option" aria-selected="false" aria-label="${esc(h.kind+' '+title+', '+path)}" data-choice="${i}">${h.kind==='Text'||h.kind==='File'?fileIcon(h.file):badge(h.kind)}<span class="clip">${h.kind==='Text'?snippet(h):esc(h.label)}</span><small>${esc(path)}</small></div>`
  }).join('')
  list.hidden=false
  input.setAttribute('aria-expanded','true')
  selectSearchResult(0)
}
function openBlame(sha,doc,n,pullOnly=false){
  pinnedCommit=sha
  renderSide()
  return reviews.open('pulls',{blame:sha,preferred:doc.path,blameText:doc.lines[n-1],pullOnly})
}
function addBlameActions(sha,doc,n){
  const author=doc.blame[n-1]?.author
  popup.insertAdjacentHTML('beforeend','<div class="clip">'+esc([sha.slice(0,8),author].filter(Boolean).join(' · '))+'</div>')
  function option(label,glyph,open){
    const button=document.createElement('button')
    button.type='button'
    button.innerHTML=glyph
    button.append(label)
    button.onclick=event=>{
      event.stopPropagation()
      popup.hidden=true
      if(file===doc)open()
    }
    popup.append(button)
  }
  option('Open pull request',$('#pulls svg').outerHTML,()=>openBlame(sha,doc,n,true))
  option('Open commit',icon('git-commit-horizontal'),()=>handlers.commit(sha))
}
let menuScroll,menuId=0
async function menu(id,x,y,selection,blameSha,keyboard=false){
  const serial=++menuId
  const doc=file, n=line
  const s=id==null?null:await symbol(id).catch(()=>null)
  if(serial!==menuId||doc!==file||line!==n||(id!=null&&selected!==id)||dialog.open||reviews.active()||keyboard&&document.activeElement!==code)return
  popup.innerHTML=!s?'':'<div class="clip">'+esc(s.signature)+'</div>'+
    btn('definition','Go to Declaration','corner-down-left','Go to Declaration<kbd>'+shortcut('Ctrl B')+'</kbd>')+
    btn('usages','Find Usages','search','Find Usages ('+s.usages.length+')<kbd>'+shortcut('Alt F7')+'</kbd>')+
    btn('implementations','Implementations','list-tree','Implementations ('+s.implementations.length+')')+
    btn('calls','Outgoing Calls','network','Outgoing Calls ('+s.calls.length+')')+
    (['Method','Constructor'].includes(s.kind)?btn('diagram','Call Hierarchy','git-fork','Call Hierarchy'):'')
  if(blameSha)addBlameActions(blameSha,doc,n)
  const start=selection?+selection.first.dataset.line:n
  const end=selection?+selection.last.dataset.line:n
  addLineActions(popup,doc.path,n,githubFileLink(status.stats.githubRepository,status.sha,doc.path,start,end),selection)
  discussions.addMenu(popup,doc,start,end)
  menuScroll={top:code.scrollTop,left:code.scrollLeft}
  popup.hidden=false
  placeMenu(popup,x,y+5)
  if(keyboard)popup.querySelector('button')?.focus({preventScroll:true})
}
editorKeys(code,{
  announce:announcePosition,
  move(n,c){setPosition(n,c);highlight();reveal()},
  menu(row){
    reveal()
    const rect=(row.querySelector('.focus')||row.querySelector('pre')).getBoundingClientRect()
    const bounds=code.getBoundingClientRect()
    const x=Math.max(rect.left,bounds.left+10)
    const y=Math.min(rect.bottom,bounds.bottom)
    void menu(selected,x,y,selectedCode(code,row,'.line > pre'),row.querySelector('.blame')?.dataset.commit,true)
  }
})
popup.addEventListener('keydown',e=>{
  if(e.key==='Escape'||e.key==='Tab'){
    e.preventDefault()
    popup.hidden=true
    code.focus({preventScroll:true})
  }else if(e.target.matches('button')&&['ArrowDown','ArrowUp','Home','End'].includes(e.key)){
    e.preventDefault()
    const items=[...popup.querySelectorAll('button')]
    const next=items.indexOf(e.target)+(e.key==='ArrowUp'?-1:1)
    items[e.key==='Home'?0:e.key==='End'?items.length-1:(next+items.length)%items.length].focus()
  }
})
popup.addEventListener('click',e=>{
  if(e.target.closest('button')&&!e.detail)code.focus({preventScroll:true})
},true)
let nodes=[]
async function diagram(id){
  if(!semanticReady())return noLinks()
  if(id==null)return toast('Select a method first')
  const s=await symbol(id)
  if(!['Method','Constructor'].includes(s.kind))return toast('Select a method first')
  nodes=[]
  function node(hit,primary=false){
    const index=nodes.push(hit)-1
    const name=hit.label.split('(')[0].split(' ').at(-1)
    return `<button class="${primary?'primary':''}" data-node="${index}" title="${esc(hit.label+' · '+base(hit.file)+':'+hit.line)}">${badge('Method')}<span class="clip">${esc(name||base(hit.file))}</span></button>`
  }
  function group(label,hits){
    return '<div><span class="muted">'+label+' · '+hits.length+'</span>'+hits.map(h=>node(h)).join('')+'</div>'
  }
  modal('Call Hierarchy', '<div class="graph">'+group('Callers',s.usages)+icon('arrow-right')+
    '<div><span class="muted">Declaration</span>'+node(s.declaration,true)+'</div>'+
    icon('arrow-right')+group('Outgoing calls',s.calls)+'</div>')
}
const assemblyWorkspace=$('#assemblyWorkspace')
let reviewMap=null
let requestedAssembly=new URLSearchParams(location.hash.slice(1)).get('assemblies'),graphName=''
const graph=assemblyBrowser({
  icon,onClose:closeAssemblies,onSelect:selectAssembly,
  async openFile(path){
    const review=reviewMap
    closeAssemblies()
    if(review)return review.openFile(path)
    try{await openFile({file:path})}
    catch(error){toast(error.message)}
  }
})
// Preserve the editor location beneath the assembly selection, just like a PR.
function selectAssembly(name){
  if(!assemblyWorkspace.open||reviewMap)return
  graphName=name||''
  const hash=new URLSearchParams(location.hash.slice(1))
  hash.set('assemblies',graphName)
  history.replaceState(null,'','#'+hash)
}
function closeAssemblies(){
  if(!assemblyWorkspace.open)return
  graph.close()
  if(reviewMap){
    const context=reviewMap
    reviewMap=null
    assemblyWorkspace.close()
    context.restore()
    return
  }
  nav.show()
  assemblyWorkspace.close()
  const hash=new URLSearchParams(location.hash.slice(1))
  hash.delete('assemblies')
  history.replaceState(null,'',location.pathname+location.search+(hash.size?'#'+hash:''))
}
function leaveAssemblies(action){
  if(action==='branches')return branches()
  if(!['close','pulls','commits'].includes(action))return
  const review=reviewMap
  closeAssemblies()
  if(review){
    if(action===review.view)return
    if(action==='close')return reviews.close()
    return reviews.open(action)
  }
  if(action==='pulls')return actions.reviews()
  if(action==='commits')return actions.commits()
}
assemblyWorkspace.addEventListener('cancel',event=>{
  event.preventDefault()
  closeAssemblies()
})
assemblyWorkspace.addEventListener('click',event=>{
  event.stopPropagation()
  const tab=event.target.closest('.workspaceNav [data-rv]')
  if(tab)leaveAssemblies(tab.dataset.rv)
})
async function showAssemblies(name,context=null){
  const reveal=!!name||!!context
  name??=file?.assembly||(file?.path.endsWith('.asmdef')?file.path:null)
  if(assemblyWorkspace.open||!status?.stats.unityMode){
    context?.restore()
    return
  }
  if(!context&&!status.ready)return toast('Assembly dependencies are available after indexing')
  if(!context&&reviews.active()){
    reviews.close()
    if(reviews.active())return
  }
  if(dialog.open)dialog.close()
  popup.hidden=true
  requestedAssembly=null
  reviewMap=context
  nav.show(assemblyWorkspace.querySelector('.rv-top'),'assemblies')
  assemblyWorkspace.showModal()
  selectAssembly(name)
  try{
    await graph.open({host:$('#assemblyBrowser'),sha:context?.sha||status.sha,name:status.stats.name,assembly:name||null,context,
      reveal,preferences:assemblyPreferences(status.stats)})
  }catch(error){
    if(!assemblyWorkspace.open||error.name==='AbortError')return
    closeAssemblies()
    if(context)throw error
    toast(error.message)
  }
}
function saveOptions(){
  try{localStorage.atlasOptions=JSON.stringify(options)}catch{toast('Settings apply to this tab only.')}
}
function resizeFont(delta){
  function applySize(){
    if(delta===null){
      delete options.size
      document.body.style.removeProperty('--size')
    }else{
      options.size=Math.min(22,Math.max(11,(options.size||parseInt(getComputedStyle(code).fontSize))+delta))
      document.body.style.setProperty('--size',options.size+'px')
    }
  }
  if(file)preserveScroll(applySize);else applySize()
  saveOptions()
  if($('#fontSize'))$('#fontSize').textContent=parseInt(getComputedStyle(code).fontSize)+' px'
  if($('#fontReset'))$('#fontReset').disabled=!options.size
}
function setBlame(enabled){
  if(!enabled)cancelBlame()
  blame=options.blame=enabled
  const control=$('#settingsBlame')
  if(control)control.checked=blame
  saveOptions()
  if(!file)return
  if(previewing()){if(blame)showSource();return}
  if(innerWidth<970){visible=!blame&&!compact();renderSide()}
  preserveScroll(renderCode)
  loadBlame()
}
function setWrap(enabled){
  options.wrap=enabled
  saveOptions()
  const render=()=>code.classList.toggle('wrapLines',enabled)
  if(file)preserveScroll(render);else render()
  if(enabled)code.scrollLeft=0
}
const authLabels={
  git:'Git Credential Manager',gh:'GitHub CLI',token:'Environment token',
  anonymous:'Anonymous',offline:'Offline',demo:'Demo'
}
const uiFailures={errors:0,rejected:0}
window.addEventListener('error',()=>uiFailures.errors++)
window.addEventListener('unhandledrejection',()=>uiFailures.rejected++)
const diagnosticsButton=()=>btn('saveReport','Save versions and index statistics locally. Source code, credentials and paths are excluded.','','Save diagnostics ZIP…')
let savingReport=false
async function saveReport(){
  if(savingReport)return
  savingReport=true
  const notify=message=>{
    const footer=dialog.open&&dialog.querySelector('.settingsFooter')
    if(!footer)return toast(message)
    const note=footer.querySelector('[role=status]')||document.createElement('span')
    note.setAttribute('role','status')
    note.textContent=message
    footer.prepend(note)
  }
  try{
    if(desktop){
      if(await desktop.exportDiagnostics(uiFailures))notify('Saved locally. Review the ZIP before sharing.')
    }else{
      const response=await fetch('/api/diagnostics.zip',{cache:'no-store'})
      if(!response.ok||!response.headers.get('content-type')?.includes('application/zip'))throw Error()
      const link=document.createElement('a')
      link.href=URL.createObjectURL(await response.blob())
      link.download='CodeAtlas-diagnostics-'+Date.now()+'.zip'
      document.body.append(link)
      link.click()
      link.remove()
      setTimeout(()=>URL.revokeObjectURL(link.href),60000)
    }
  }catch(error){
    notify(typeof error==='string'?error:'Diagnostics unavailable. Try Desktop settings in the launcher.')
  }finally{savingReport=false}
}
function settings(){
  modal('Project settings',`<div class="settings">
    <div class="settingsNav" role="group" aria-label="Settings sections">
      <button type="button" data-settings-section="appearance" aria-pressed="true">Appearance</button>
      ${status?.stats?.unityMode?'<button type="button" data-settings-section="assemblies" aria-pressed="false">Assemblies</button>':''}
      <button type="button" data-settings-section="reviews" aria-pressed="false">Pull requests</button>
      <button type="button" data-settings-section="git" aria-pressed="false">Git &amp; GitHub</button>
    </div>
    <section class="settingsPanel" aria-label="Appearance"></section>
    <div class="settingsFooter">${diagnosticsButton()}${btn('status','Open backend statistics','layers','Backend statistics')}</div>
  </div>`)
  const root=dialog.querySelector('.settings'), panel=root.querySelector('.settingsPanel')
  function appearance(){
    panel.innerHTML=`<atlas-themes></atlas-themes>
      <p class="settingsNote">${desktop?'Theme applies to all projects. Editor settings are saved for this project address.':'Appearance is saved in this browser for this project address.'}</p>
      <div class="settingsPreference"><span>Editor font size</span><div class="fontControls">${btn('smaller','Decrease font size','minus')}
      <output id="fontSize" aria-live="polite">${parseInt(getComputedStyle(code).fontSize)} px</output>${btn('bigger','Increase font size','','＋')}
      <button id="fontReset" type="button" data-action="resetFont" ${options.size?'':'disabled'}>Reset</button></div></div>
      <label class="settingsPreference">Show Git blame<input id="settingsBlame" type="checkbox" ${blame?'checked':''}></label>
      <label class="settingsPreference">Wrap long lines<input id="settingsWrap" type="checkbox" ${options.wrap?'checked':''}></label>
      ${btn('keys','Keyboard Shortcuts','keyboard','Keyboard Shortcuts','opt')}`
    panel.querySelector('#settingsBlame').addEventListener('change',event=>setBlame(event.target.checked))
    panel.querySelector('#settingsWrap').addEventListener('change',event=>setWrap(event.target.checked))
  }
  appearance()
  root.querySelector('.settingsNav').addEventListener('click',event=>{
    const section=event.target.closest('button[data-settings-section]')
    if(!section || section.getAttribute('aria-pressed')==='true')return
    root.querySelector('[aria-pressed="true"]').setAttribute('aria-pressed','false')
    section.setAttribute('aria-pressed','true')
    panel.setAttribute('aria-label',section.textContent)
    if(section.dataset.settingsSection==='appearance')return appearance()
    if(section.dataset.settingsSection==='reviews')return reviews.settings(panel)
    if(section.dataset.settingsSection==='assemblies')return assemblySettings(panel,status.stats)
    gitSettings(panel)
  })
}
function chooseReviewAccount(number,onChanged){
  modal('Review account · #'+esc(number),'<div class="settings settingsPanel"></div>')
  gitSettings(dialog.querySelector('.settingsPanel'),onChanged)
}
function gitSettings(panel,onChanged){
  panel.innerHTML=`<div class="settingsToolsBar"><strong class="clip">${esc(status?.stats?.name||'Git & GitHub')}</strong>
    <button type="button" title="Refresh Git and GitHub status" aria-label="Refresh Git and GitHub status">${icon('refresh-cw')}<span>Refresh</span></button>
  </div><div class="settingsTools"></div>`
  const refreshStatus=panel.querySelector('.settingsToolsBar button'), content=panel.querySelector('.settingsTools')
  async function loadTools(){
    refreshStatus.disabled=true
    content.innerHTML='<p class="settingsNote" role="status">Checking Git and GitHub…</p>'
    try{
      const tools=await api('tools')
      if(dialog.open && content.isConnected)renderGitSettings(content,tools,refreshStatus,onChanged)
    }catch{
      if(dialog.open && content.isConnected)content.firstElementChild.textContent='Could not load Git and GitHub settings.'
    }finally{
      refreshStatus.disabled=false
    }
  }
  refreshStatus.addEventListener('click',loadTools)
  void loadTools()
}
function renderGitSettings(panel,tools,refreshStatus,onChanged){
  const accounts=tools.accounts.filter(account=>account.mode==='git' || account.mode==='gh')
  const rows=[
    ['Repository',tools.repository??'No GitHub repository'],
    ['Authentication',authLabels[tools.mode]??tools.mode]
  ]
  if(tools.account)rows.push(['Review account','@'+tools.account])
  if(!onChanged)rows.push(['Git',tools.git??'Not found'],['GitHub CLI',tools.gh??'Not found'],['Git Credential Manager',tools.manager?.split('+')[0]??'Not found'])
  const health=tools.accountHealth
  const showAccounts=tools.repository && !['offline','demo'].includes(tools.mode)
  if(!onChanged && showAccounts && health){
    const count=(status,total)=>status==='failed'?'Check failed':status==='unavailable'?'Unavailable':String(total)
    rows.push(['Saved sign-ins','gh · '+count(health.ghStatus,health.ghAccountCount)+'   /   Git Credential Manager · '+count(health.gitStatus,health.gitAccountCount)])
  }
  if(!onChanged && tools.cacheEnabled===false)rows.push(['Review cache','Disabled · --no-cache'])
  else if(!onChanged && tools.cacheLimitBytes>0){
    const format=value=>value.toLocaleString(undefined,{maximumFractionDigits:1})
    const limit=format(tools.cacheLimitBytes/1e9)+' GB'
    const bytes=tools.cacheUsedBytes
    const [unitSize,unit]=[[1e9,'GB'],[1e6,'MB'],[1e3,'kB']].find(([size])=>bytes>=size)??[1,'B']
    const used=bytes==null?null:format(bytes/unitSize)+' '+unit
    const entries=tools.cacheEntries==null?'':' · '+format(tools.cacheEntries)+(tools.cacheEntries===1?' entry':' entries')
    rows.push(['Review cache',(used===null?limit+' limit':used+' / '+limit)+entries])
  }
  panel.innerHTML='<dl class="settingsFacts">'+rows.map(([label,value])=>`<div><dt>${label}</dt><dd>${esc(value)}</dd></div>`).join('')+'</dl>'
    +(tools.message?`<p class="settingsNote">${esc(tools.message)}</p>`:'')
  if(showAccounts){
    panel.insertAdjacentHTML('afterbegin','<p class="settingsNote" id="reviewScope">Comments and replies use this account in all tabs for this repository until the project restarts. Desktop updates and terminal sign-ins stay unchanged.</p>')
    const help=document.createElement('div')
    const note=text=>{
      const p=document.createElement('p')
      p.className='settingsNote'
      p.textContent=text
      help.append(p)
    }
    if(health?.ghStatus==='failed')note('GitHub CLI could not list saved accounts. Check gh auth status --hostname github.com in Terminal, then press Refresh.')
    if(health?.ghUnverifiedCount)note('GitHub CLI could not verify '+health.ghUnverifiedCount+' saved sign-in(s). Check gh auth status --hostname github.com in Terminal.')
    if(tools.mode==='token')note('An environment token is active. You can select a saved sign-in for this project.')
    const details=document.createElement('details')
    details.className='settingsNote'
    details.open=!accounts.length
    details.innerHTML='<summary>Missing a work account?</summary><p>SSH access and browser sessions do not add GitHub CLI accounts. '+(tools.gh?'':'Install GitHub CLI first. ')+'In Terminal, run <code>gh auth login --hostname github.com --web</code> and choose your work account. Then press Refresh and select it here. Signing in can change the active account in gh.</p>'
    help.append(details)
    panel.append(help)
  }
  if(!tools.canSwitch || !accounts.length)return
  const current=accounts.findIndex(account=>account.mode===tools.mode && account.login===tools.account)
  panel.insertAdjacentHTML('afterbegin',`<form class="settingsAccount">
    <label for="settingsAccount">Review account</label>
    <div><select id="settingsAccount" aria-describedby="reviewScope" required><option value="">Choose an account</option>
    ${accounts.map((account,index)=>`<option value="${index}" ${index===current?'selected':''}>@${esc(account.login)} · ${authLabels[account.mode]}</option>`).join('')}
    </select><button type="submit" disabled>Use account</button></div>
    <p class="settingsError" role="alert" hidden></p>
  </form>`)
  const form=panel.querySelector('form'), select=form.querySelector('select'), button=form.querySelector('button')
  const error=form.querySelector('.settingsError')
  const updateButton=()=>{button.disabled=!select.value || Number(select.value)===current}
  select.addEventListener('change',()=>{error.hidden=true;updateButton()})
  form.addEventListener('submit',async event=>{
    event.preventDefault()
    if(button.disabled)return
    const {mode,login}=accounts[Number(select.value)]
    const snapshot=status
    button.disabled=select.disabled=refreshStatus.disabled=true
    button.textContent='Switching…'
    error.hidden=true
    try{
      const response=await fetch('/api/tools/account?'+new URLSearchParams({sha:snapshot.sha}),{
        method:'POST',headers:{'Content-Type':'application/json','X-CodeAtlas-Session':snapshot.stats.serverId},
        body:JSON.stringify({mode,login})
      })
      const result=await response.json().catch(()=>null)
      if(response.ok){
        if(onChanged){
          if(dialog.open&&panel.isConnected)dialog.close()
          onChanged()
        }else if(dialog.open&&panel.isConnected){
          refreshStatus.disabled=false
          renderGitSettings(panel,result,refreshStatus)
        }
        return
      }
      throw Error(result?.error||'Could not switch GitHub accounts.')
    }catch(failure){
      error.textContent=failure.message || 'Could not switch GitHub accounts.'
      error.hidden=false
      select.disabled=refreshStatus.disabled=false
      button.textContent='Use account'
      updateButton()
    }
  })
}
function side(m){
  visible=mode!==m||!visible
  mode=m
  renderSide()
}
Object.assign(actions,{
  reviews:()=>reviewLabel?location.assign($('#reviewBack').href):reviews.open('pulls'),
  pull:pull.open,
  branches,
  commits:()=>reviews.open('commits'),
  fileHistory:()=>{
    if(!file)return reviews.open('commits')
    const repo=returnRoute.get('repo'),source=returnRoute.get('source')
    if(!reviewLabel||!repo||!source)return reviews.history(file.path)
    const head=routeParams.get('pullHead')||revision
    const previous=file.path===routeParams.get('renamedTo')?routeParams.get('renamedFrom'):null
    return reviews.history(file.path,{repo,source,number:reviewNumber,head},previous,revision===head?null:revision,true)
  },
  solution:()=>side('solution'),history:()=>side('history'),structure:()=>side('structure'),
  hideSide:()=>{visible=false;renderSide()},
  locate:()=>{expandPath();renderSide();$('#tree .sel')?.scrollIntoView({block:'nearest'})},
  collapse:()=>{
    if(closed.has('/'))expandPath()
    else {
      closed.add('/')
      for(const node of treeRoot.folders.values())closed.add(node.key)
    }
    renderSide()
  },
  back:()=>jump(-1),next:()=>jump(1),
  mdPreview:()=>!previewing()&&previewMarkdown(),mdSource:showSource,
  blame:()=>{if(previewing()){showSource();if(blame)return}setBlame(!blame)},
  share:async()=>{await navigator.clipboard.writeText(location.href);toast(previewing()?'Document link copied':'Link to line '+line+' copied')},
  search:()=>search(),text:()=>search('text'),fileFind:fileFind.open,
  dismiss:()=>dialog.close(),
  assemblies:()=>status?.stats.unityMode?showAssemblies():toast('Assembly graph requires Unity mode'),
  saveReport,
  retryIndex,
  indexHealth:()=>indexHealth({api,modal,dialog,esc,openFile,sha:status.sha}),
  agentActivity:()=>agentActivity({api,modal,dialog,esc}),
  status:async()=>{
    if(!status?.stats)return
    const retry=status.stats.error&&!revision?btn('retryIndex','Retry indexing','refresh-cw','Retry'):''
    modal('Backend · Index status','<div class="backend-links">'+(status.sha&&!status.preview?btn('indexHealth','Inspect errors and skipped files','layers','Index health'):'')+
      btn('agentActivity','View recent graph requests','history','Agent activity')+'</div><div id="liveStats">'+statsPanel()+'</div><div class="settingsFooter">'+diagnosticsButton()+retry+'</div>')
    const update=await api('status',{details:true})
    if(status&&status.sha===update.sha&&update.stats.target===status.stats.target){
      status.stats.diagnostics=update.stats.diagnostics
      showStats()
    }
  },
  settings,
  smaller:()=>resizeFont(-1),bigger:()=>resizeFont(1),resetFont:()=>resizeFont(null),
  keys:()=>modal('Keyboard Shortcuts','<div class="pad">'+Object.entries(keys).map(([k,v])=>'<div class="opt">'+k+'<kbd>'+shortcut(v)+'</kbd></div>').join('')+'</div>'),
  up:()=>chooseHit(resultIndex<0?-1:resultIndex-1),down:()=>chooseHit(resultIndex+1),
  pinResult:()=>{
    pinnedResults=pinnedResults===activeResults?undefined:activeResults
    const record=saveResults()
    restoreResults(record)
    $('#resultTitle [data-action=pinResult]').focus({preventScroll:true})
  },
  origin:()=>openFile(result.declaration),
  maximize:()=>{panel.style.height=panel.style.height?'':'55%';reveal()},
  find:()=>{if(!result)return showResults(selected);panel.hidden=!panel.hidden;renderSide();reveal()},
  hideResults:()=>{panel.hidden=true;renderSide()},
  usages:()=>showResults(selected),implementations:()=>showResults(selected,'implementations'),
  definition:()=>go(selected),calls:()=>showResults(selected,'calls'),
  graph:()=>diagram(activeMember()?.id??selected),diagram:()=>diagram(selected)
})
Object.assign(handlers,{
  action:a=>actions[a](),
  node:i=>{dialog.close();return openFile(nodes[i])},
  example:pair=>{
    const [i,j]=pair.split('-')
    const sample=status.stats.diagnostics?.[i]?.examples[j]
    if(!sample||status.stats.target!==status.sha)return
    dialog.close()
    return openFile(sample)
  },
  group:g=>{if(!closed.delete(g))closed.add(g);renderSide()},
  file:i=>openFile({file:status.files[i]}),
  tab:i=>openFile([...visits].reverse().find(v=>v.file===tabs[i])||{file:tabs[i]}),
  close:i=>{
    if(tabs.length<2)return toast('One tab stays open')
    if(tabs.splice(+i,1)[0]===file.path)return handlers.tab(Math.min(i,tabs.length-1))
    renderTabs()
  },
  hit:i=>chooseHit(+i),member:i=>openFile(file.members[i].declaration),
  resultTab:i=>{
    saveResults()
    restoreResults(recentResults[i])
    $('#resultTabs [aria-pressed=true]').focus({preventScroll:true})
  },
  lens:i=>showResults(+i),impl:i=>showResults(+i,'implementations'),
  commit:sha=>{pinnedCommit=sha;renderSide();return reviews.open('commits',{id:sha,preferred:file?.path})},
  fold:i=>{
    if(!folds.delete(+i)){
      folds.add(+i)
      if(line>+i+1&&line<=foldBlocks(file.lines)[i]+1)setPosition(+i+1)
    }
    renderCode()
  },
  number:n=>{setPosition(+n);highlight();reveal()},
  scope:s=>{
    scope=s
    renderSearchScopes()
    $('#overlay .query input').focus()
    return updateSearch()
  },
  choice:async i=>{
    const hit=suggestions[i]
    if(!hit)return
    const context=reviewSearch
    const original=workingSearch
    dialog.close()
    if(original)return local.openMatch(hit,()=>search(original.scope,null,original.query))
    if(context)return context.open(hit)
    await openFile(hit.kind==='Text'&&isMarkdown(hit.file)?{...hit,source:true}:hit)
    if(file?.path===hit.file&&!dialog.open&&!reviews.active())(previewing()?mdPreview:code).focus({preventScroll:true})
  }
})

async function handle(e){
  if(assemblyWorkspace.open&&!dialog.contains(e.target))return
  if((reviews.active()&&!dialog.contains(e.target))||e.target.closest('#mdPreview'))return
  if(!status?.files&&!e.target.closest('[data-action="status"],[data-action="settings"],[data-action="saveReport"],[data-action="dismiss"],dialog'))return
  const el=e.target.closest('[data-id]')
  popup.hidden=true
  if(e.target===dialog){
    const r=dialog.getBoundingClientRect()
    if(e.clientX<r.left||e.clientY<r.top||e.clientX>r.right||e.clientY>r.bottom)dialog.close()
    return
  }
  if(el){
    if(window.getSelection().toString()&&e.type==='click')return
    setPosition(+el.closest('.line').dataset.line,+el.dataset.col)
    highlight()
    if(e.ctrlKey||e.metaKey)return go(selected)
    if(e.altKey)return showResults(selected)
    return menu(selected,e.clientX,e.clientY)
  }
  const attribution=e.target.closest('#code .blame[data-commit]')
  if(attribution && !e.shiftKey){
    const line=Number(attribution.closest('.line').dataset.line)
    return openBlame(attribution.dataset.commit,file,line)
  }
  for(let node=e.target;node&&node!==document;node=node.parentElement){
    for(const key of Object.keys(node.dataset||{})){
      if(Object.hasOwn(handlers,key)){
        if(key==='action'&&!file&&!['status','dismiss','search','text','solution','structure','history','branches','reviews','commits','fileHistory','assemblies',
          'hideSide','saveReport','retryIndex','indexHealth','agentActivity','settings','keys','smaller','bigger','resetFont'].includes(node.dataset[key]))return
        return handlers[key](node.dataset[key])
      }
    }
    if(node.classList?.contains('line')){
      setPosition(+node.dataset.line)
      highlight()
      return
    }
  }
}
document.addEventListener('click',handle)
code.addEventListener('contextmenu',e=>{
  const row=e.target.closest('.line')
  if(!row||reviews.active()||!file)return
  const selection=selectedCode(code,row,'.line > pre')
  e.preventDefault()
  const token=e.target.closest('[data-id]')
  popup.hidden=true
  setPosition(+row.dataset.line,token?+token.dataset.col:1,false)
  highlight()
  menu(token?selected:null,e.clientX,e.clientY,selection,e.target.closest('.blame[data-commit]')?.dataset.commit)
})
code.addEventListener('scroll',()=>{
  // A queued scroll event from revealing the line can arrive after the right click.
  if(menuScroll&&(code.scrollTop!==menuScroll.top||code.scrollLeft!==menuScroll.left))popup.hidden=true
})
document.addEventListener('keydown',e=>{
  if(assemblyWorkspace.open&&!dialog.open){
    if(!e.defaultPrevented&&!e.isComposing&&e.altKey&&!e.shiftKey&&!e.ctrlKey&&!e.metaKey&&
        (e.target===document.body||e.target.closest('dialog')===assemblyWorkspace)){
      const action={Digit6:'close',Digit8:'commits',Digit9:'pulls'}[e.code]
      if(action){e.preventDefault();if(!e.repeat){
        if(action==='close'&&reviewMap)closeAssemblies()
        else leaveAssemblies(action)
      }}
    }
    return
  }
  if(reviews.active()&&!(dialog.open&&reviewSearch))return
  if(e.defaultPrevented)return
  if(e.key==='Escape'){menuId++;popup.hidden=true}
  if(dialog.open){
    if(!$('#suggest')||e.target!==$('#overlay .query input')||e.isComposing)return
    if(['ArrowDown','ArrowUp'].includes(e.key)&&suggestions.length){
      e.preventDefault()
      selectSearchResult((choice+(e.key==='ArrowDown'?1:-1)+suggestions.length)%suggestions.length)
    }
    if(e.key==='Enter'){e.preventDefault();handlers.choice(choice)}
    return
  }
  if(!status?.files)return
  if(e.key==='Escape'&&fileFind.visible()&&!e.isComposing){
    e.preventDefault()
    fileFind.close(true)
    return
  }
  const key=(e.ctrlKey||e.metaKey?'Ctrl':'')+(e.altKey?'Alt':'')+(e.shiftKey?'Shift':'')+e.code.replace(/^(Key|Digit)/,'')
  const action={Alt9:'reviews',Alt8:'commits',CtrlK:'search',CtrlShiftF:'text',CtrlF:file?'fileFind':'text',CtrlB:'definition',F12:'definition',AltF7:'usages',ShiftF12:'usages',
    CtrlAltB:'implementations',Alt1:'solution',Alt6:'assemblies',Alt7:'structure',Alt3:'find',AltB:'blame',CtrlShiftL:'share',AltArrowLeft:'back',AltArrowRight:'next'}[key]
  if(action&&(file||['search','text','solution','structure','assemblies'].includes(action))){
    e.preventDefault();popup.hidden=true;actions[action]()
  }
})
for(const [selector,name] of [['#widthGrip','--panel'],['#heightGrip','--bottom']]){
  const grip=$(selector)
  grip.onpointerdown=e=>{
    grip.setPointerCapture(e.pointerId)
    if(name==='--bottom')panel.style.height=''
    grip.onpointermove=ev=>{
      const value=name==='--panel'?Math.max(190,Math.min(innerWidth*.45,ev.clientX-45)):Math.max(94,Math.min(innerHeight-270,innerHeight-ev.clientY-27))
      document.body.style.setProperty(name,value+'px')
    }
    grip.onlostpointercapture=()=>grip.onpointermove=null
  }
}
function number(n){return n==null?'—':n.toLocaleString('en-US')}
function duration(sec){
  return sec<60?sec.toFixed(1)+' s':Math.floor(sec/60)+'m '+Math.floor(sec%60)+'s'
}
function diagnosticsView(s){
  if(!s.diagnostics?.length)return ''
  const current=status.sha===s.target&&s.progress.number===3
  const groups=s.diagnostics.map((g,i)=>{
    const examples=g.examples.map((eg,j)=>{
      const label='<span>'+esc(eg.message)+'</span><code>'+esc(eg.file)+':'+eg.line+'</code>'
      return current?`<button class="example" data-example="${i}-${j}">${label}</button>`:'<div class="example">'+label+'</div>'
    }).join('')
    return `<section class="diagGroup"><strong>${esc(g.code)}</strong><span> × ${number(g.count)}</span>${examples}</section>`
  }).join('')
  return '<div class="diagnostics"><strong>Roslyn diagnostics</strong><p>Missing DLLs, project references and defines can affect many files. Up to 3 examples per code.</p>'+groups+'</div>'
}
function updateView(update){
  if(!update)return ''
  const {mode,rebuilt,reused,baseSha,changedFiles,contextAssemblies,apiReused,reusedFilesInAssembly}=update
  const label={full:'Full index',partial:'Incremental index',unchanged:'Code unchanged',hit:'Cached index'}[mode]
  const base=baseSha?' · from '+esc(baseSha.slice(0,7)):''
  const info=mode==='partial'?'<div>'+number(changedFiles)+' changed C# paths · '+number(contextAssemblies)+' dependencies loaded for binding</div>':''
  const avoided=apiReused?'<div>API unchanged · '+number(apiReused)+' dependent '+(apiReused===1?'assembly':'assemblies')+' skipped</div>':''
  const scope=reusedFilesInAssembly?'<div>Analyzed '+number(changedFiles)+(changedFiles===1?' file':' files')+
    ' · '+number(reusedFilesInAssembly)+' reused in '+(rebuilt===1?'the same assembly':'updated assemblies')+'</div>':info
  const action=(rebuilt===1?' assembly':' assemblies')+(reusedFilesInAssembly?' updated':' rebuilt')
  return '<div>'+label+base+' · '+number(rebuilt)+action+' · '+number(reused)+' reused</div>'+scope+avoided
}
function rebuildView(reason,changes,label='Full index'){
  if(!reason)return ''
  const why={
    noBaseline:'No previous index available',profileChanged:'Analysis profile changed',
    uncachedLibraries:'External libraries require a fresh check',nonUnity:'Single-assembly analysis',
    assemblySetChanged:'Active assemblies changed',
    allAssembliesAffected:'All assemblies affected',graphCycle:'Assembly dependency cycle',
    configurationChanged:'Compilation settings changed',documentsOnly:'Documents only',textOnly:'Text-only mode',
    noSources:'No indexed sources left',incrementalError:'Incremental analysis failed',
    other:'Previous index could not be reused'
  }[reason]
  const counts=changes?.changedFiles==null?'':'<div>Changed paths · C# '+number(changes.changedFiles)+
    ' · Config '+number(changes.changedConfigPaths)+' (asmdef '+number(changes.changedAsmdefs)+
    ', asmref '+number(changes.changedAsmrefs)+')</div>'
  return '<div>'+label+' · '+esc(why||reason)+'</div>'+counts
}
function unityView(u){
  if(!u)return ''
  return '<div>'+btn('assemblies','Explore dependencies','layers',number(u.assemblies)+' assemblies · '+number(u.edges)+' internal references','detailsButton')+
    '<div>'+number(u.external)+' external dependencies · '+number(u.textOnly)+' files with text search only</div>'+
    (u.unresolvedExternal?'<div class="warn">'+number(u.unresolvedExternal)+' unresolved external assemblies · Open dependencies for details</div>':'')+
    (u.excludedAssemblies?'<div>'+number(u.excludedAssemblies)+' assemblies excluded by Editor platform or define constraints</div>':'')+
    (u.cachedAssemblies!=null?'<div>Roslyn cache · '+number(u.cachedAssemblies)+' assemblies · '+number(u.cachedFiles)+' files reused</div>':'')+
    (u.fallbackAssemblies?'<div>'+number(u.fallbackAssemblies)+' assemblies using fallback settings</div>':'')+
    (u.warnings?'<div class="warn">'+number(u.warnings)+' assembly warnings · Open dependencies for details</div>':'')+'</div>'
}
function unityHealthView(h){
  if(!h)return ''
  const source={bee:'Bee profiles',git:'Git settings',editor:'Git + installed Editor',pack:'Reference pack'}[h.source]??'Unknown'
  return '<div class="unityHealth"><strong>Unity '+esc(h.editorVersion??'')+' · '+source+(h.editorDagKind?' · '+esc(h.editorDagKind)+'.dag':'')+'</strong>'+
    (h.source==='git'||h.source==='editor'?
      '<div>Standalone Editor · '+number(h.gitDlls||0)+' Git DLLs · '+number(h.packageDlls)+' package DLLs ('+number(h.cachedPackageDlls||0)+' from cache)</div>':
      '<div>'+number(h.responseFiles)+' response files · '+number(h.matchedProfiles)+' matched profiles · '+number(h.missingDlls)+' missing DLLs</div>')+
    '<div>UnityEngine.CoreModule · '+(h.coreModule?'Available':'Missing from profile')+'</div>'+
    (h.advice?'<div class="warn">'+esc(h.advice)+'</div>':'')+'</div>'
}
function queueLabel(s){
  if(!s.review||s.error||s.progress.number!==-1)return ''
  const item=s.monitor?.items?.find(item=>item.sha===s.target)
  if(item?.state==='preparing')return 'Preparing preview…'
  return item?.state==='queued'?indexLabel(item):''
}
function statsPanel(compactView=false){
  const s=status.stats,p=s.progress,c=s.cache
  const prep=p.number===0?esc(p.label):'Prepare files'
  const stages=s.textOnly?[prep]:[prep,'Declarations','References']
  const steps=stages.map((name,i)=>`<span class="${i===p.number?'active':i<p.number?'done':''}">${i<p.number?'✓':i+1} ${name}</span>`).join('')
  const metric=(name,value)=>'<div><span>'+name+'</span><strong>'+value+'</strong></div>'
  const waiting=p.number===-1, loading=c.state==='hit'
  const title=s.error?'Index failed':waiting||s.busy?queueLabel(s)||esc(p.label)+'…':s.documentsOnly?'Document index ready':s.textOnly?'Text index ready':p.errors||p.skipped?'Partial index':'Index ready'
  const phase=p.number===3?'Indexed':p.label
  const ratio=p.total?Math.floor(p.done*1000/p.total)/10:0
  const detail=p.number===3?number(p.total)+' files':p.number===4?'Saving to disk':p.total?
    phase+' · '+number(p.done)+' / '+number(p.total)+' files ('+number(ratio)+'%)':'Scanning Git tree'
  const work=s.fileWork&&indexSummary(s.fileWork)
  const elapsed=work&&s.timings?milliseconds(s.timings.elapsedMs):duration(s.elapsed)
  const summary=`<div class="teleTitle">${icon('layers')}<strong>${esc(s.name)}</strong><span>${esc(s.branch)} · ${s.target.slice(0,7)}</span></div>
    <div class="flexStats"><h2>${title}</h2><strong>${elapsed}</strong></div>
    ${work?`<div class="flexStats"><strong>${esc(work.files)}</strong><span>${esc(work.source)}</span></div>`:
      waiting||loading||s.error?'':`<div class="stages">${steps}</div>
    <progress aria-label="Overall file passes" max="100" value="${s.overall}"></progress>
    <div class="flexStats"><span>${detail}</span><strong>Overall · ${number(s.overall)}%</strong></div>`}
    ${s.error?'<div class="warn">'+esc(s.error)+'</div>':''}
    ${p.errors||p.skipped?'<div class="warn">'+number(p.errors)+' Roslyn errors · '+number(p.skipped)+' skipped files. Navigation may be incomplete.</div>':''}`
  if(compactView)return '<div class="telemetry">'+summary+btn('status','Backend statistics','layers','Backend statistics','detailsButton')+'</div>'
  const stagesMs={graphMs:'Unity graph',readCacheMs:'Read cache',prepareMs:'Preparation',
    declarationsMs:'Declarations',referencesMs:'References',firstSemanticFileMs:'First semantic file',saveCacheMs:'Save cache'}
  const timings=Object.entries(stagesMs).filter(([key])=>Number.isFinite(s.timings?.[key]))
    .map(([key,label])=>metric(label,number(s.timings[key])+' ms')).join('')
  return `<div class="telemetry">${summary}
    <div class="meters">
      ${metric('Source lines',number(p.lines))}
      ${metric('Symbols',s.textOnly?'Off':number(p.symbols))}
      ${metric('References',s.textOnly?'Off':number(p.links))}
      ${metric('Process RSS',number(s.memory)+' MiB')}
      ${metric('Peak RSS · sampled',number(s.peak)+' MiB')}
      ${metric('Managed heap',number(s.managed)+' MiB')}
      ${metric('Disk cache',esc(c.state))}
      ${metric(c.baseSha?'Review delta':'Snapshot size',c.bytes?(c.bytes<1024?number(c.bytes)+' B':c.bytes<1048576?number(Math.ceil(c.bytes/1024))+' KiB':(c.bytes/1048576).toFixed(1)+' MiB'):'—')}
      ${metric('Original build',s.indexedSeconds==null?'—':duration(s.indexedSeconds))}
    </div>
    ${timings?'<strong>Stage timings</strong><div class="meters">'+timings+'</div>':''}
    ${s.timings?.sourceFiles!=null?'<div>Git objects · '+(s.timings.fetchedObjects?'Fetched PR head':'Available locally')+
      ' · Read '+number(s.timings.sourceFiles)+' C# files and '+number(s.timings.otherObjects)+' other objects ('+
      number(Math.ceil(s.timings.localBytes/1024))+' KiB local)</div>':''}
    ${s.review&&s.overlay!=null?'<div>Review graph · '+(s.overlay?'Changes over the branch index':s.incremental?.mode==='unchanged'?'Shared branch index':'Full snapshot')+'</div>':''}
    ${c.baseSha?'<div>Review based on '+esc(c.baseSha.slice(0,8))+' · '+(c.state==='reused'?'no code changes':'shared branch index')+'</div>':''}
    ${c.warning?'<div class="warn">'+esc(c.warning)+'</div>':''}
    ${s.lastIndexed?'<div>Serving '+status.sha.slice(0,7)+' · '+number(s.indexedFiles)+' files · '+new Date(s.lastIndexed).toLocaleString()+'</div>':''}
    ${unityHealthView(s.unityHealth)}
    ${unityView(s.unity)}
    ${updateView(s.incremental)}
    ${rebuildView(s.fullReason,s.changes)}
    <div class="flexStats"><span>${s.documentsOnly?'Documents':s.textOnly?'Text only':s.unityMode?'Unity · Git'+(s.unityPack?' + reference pack':s.unity?.editorRefs?' + Editor DLLs':''):'Roslyn · single assembly'} · ${s.watch?'Checks every '+s.watch+'s':'Static snapshot'}</span><span>Uptime ${duration(s.uptime)}</span></div>
    ${s.autoFetch?'<div class="flexStats"><span>Fetch origin · '+number(s.autoFetch)+'s</span><span>'+(s.autoFetchAt?
      (s.autoFetchError?'Failed · ':'Updated · ')+new Date(s.autoFetchAt).toLocaleTimeString():'Waiting for first fetch')+'</span></div>':''}
    ${s.autoFetchError?'<div class="warn">'+esc(s.autoFetchError)+'</div>':''}
    ${monitorView(s.monitor,s.review)}
    ${diagnosticsView(s)}
  </div>`
}
function monitorView(m,review){
  if(!m)return ''
  const when=m.checked?new Date(m.checked).toLocaleTimeString():'Waiting for first check'
  const count=m.open==null?'':m.open+(m.open>=100?'+':'')+' open · '+esc(m.source)+' · '
  const poll=m.interval?'<div class="flexStats"><span>PR monitor · '+m.interval+'s</span><span>'+count+when+'</span></div>':''
  const progress=m.items?.map(item=>'<div class="flexStats"><span>'+(item.number?'PR #'+number(item.number):'Revision')+' · '+esc(item.sha.slice(0,8))+
    '</span><span>'+esc(indexLabel(item))+'</span></div>').join('')||''
  const pool=[m.retained==null?'':number(m.retained)+(m.capacity==null?'':' / '+number(m.capacity))+' retained',
    m.queued?number(m.queued)+' queued':'',m.active==null?'':number(m.active)+' active'].filter(Boolean).join(' · ')
  const sample=m.currentBuild??m.lastBuild
  const rebuild=review?'':rebuildView(sample?.fullReason,sample,m.currentBuild?'Current review · Full index':'Last review · Full index')
  return poll+progress+(pool?'<div class="flexStats"><span>Review indexes</span><span>'+pool+'</span></div>':'')+rebuild
    +(m.error||m.failed?'<div class="warn">'+esc(m.error||m.failed)+'</div>':'')
}
function showStats(){
  const s=status.stats,p=s.progress, warning=s.error||p.errors||p.skipped||s.cache.warning||s.autoFetchError
  setProjectName?.(s.name)
  nav.snapshot(s.name,revisionBranch||reviewLabel||local.label(s.branch,status.sha),status.sha,s.unityMode,status.ready)
  pull.update()
  branchUpdates(s)
  if(revisionBranch&&s.mainBranch&&!returnRoute.has('pr')&&!returnRoute.has('commit')){
    $('#reviewBack').textContent='← '+s.mainBranch
    $('#reviewBack').title='Return to '+s.mainBranch
  }
  if(s.monitor){
    reviews.monitor(s.monitor)
    const count=s.monitor.open
    $('#pulls').dataset.open=count==null?'':String(count)+(count>=100?'+':'')
    $('#pulls').title=s.monitor.error||shortcut('Pull requests (Alt+9)')+(count==null?'':' · '+count+' open on origin')
  }
  $('#indexed').title='Backend statistics · '+s.memory+' MiB'
  $('#indexed').className=warning?'attention':status.preview?'previewStatus':s.busy?'pending':''
  const pending=queueLabel(s)
  $('#indexed').innerHTML=icon(s.busy||pending?'refresh-cw':warning?'circle-dot':'circle-check')+
    (s.error?'Index failed':pending?pending:status.preview||s.busy||p.number<0?esc(p.label)+(p.number<0?'…':' '+number(s.overall)+'%'):s.cache.warning?'Cache issue':s.autoFetchError?'Fetch failed':warning?'Partial index':s.documentsOnly?'Documents':s.textOnly?'Text only':'Indexed')
  $('#sha').innerHTML=icon('git-commit-horizontal')+(status.sha||s.target).slice(0,7)
  for(const button of $$('nav [data-action="graph"],nav [data-action="find"]'))button.disabled=!semanticReady()
  if(!$('#startup').hidden){
    $('#initialStats').innerHTML=statsPanel(true)
    $('#retryIndex').hidden=!s.error||!!revision
  }
  if(dialog.open&&$('#liveStats'))$('#liveStats').innerHTML=statsPanel()
  if(reopenBranches&&status.files&&!dialog.open&&!reviews.active()){
    reopenBranches=false
    branches()
  }
  if(requestedAssembly!==null&&status.ready&&s.unityMode&&!dialog.open&&!reviews.active()){
    const name=requestedAssembly
    requestedAssembly=null
    showAssemblies(name||undefined).catch(error=>toast(error.message))
  }
}
let lastLog='', offline=false, refreshTimer, retrying=false
const backToProjects=$('#backToProjects')
if(setProjectName){
  backToProjects.hidden=false
  backToProjects.onclick=async()=>{
    backToProjects.disabled=true
    try{await desktop.showProjects('projects',true)}
    catch{toast('Could not return to Projects. Close this project window to return to the launcher.')}
    finally{backToProjects.disabled=false}
  }
}
$('#retryIndex').onclick=retryIndex
async function retryIndex(){
  if(retrying||expired)return
  retrying=true
  $('#retryIndex').disabled=true
  try{
    if(status?.stats.error&&!revision){
      const response=await fetch('/api/index/retry',{
        method:'POST',headers:{'Content-Type':'application/json','X-CodeAtlas-Session':status.stats.serverId},
        body:'{}',signal:AbortSignal.timeout?.(15000)
      })
      if(!response.ok)throw Error()
      toast('Retry requested')
    }
    if(dialog.open&&$('#liveStats'))dialog.close()
    if(refreshTimer){
      clearTimeout(refreshTimer)
      await refresh()
    }
  }catch{toast('Could not retry. Check the local backend and try again.')}
  finally{retrying=false;$('#retryIndex').disabled=false}
}
async function logProgress(s){
  const p=s.progress
  const bucket=p.total?Math.floor(p.done*10/p.total):0
  const key=[s.target,p.number,bucket,s.cache.state,s.error].join('|')
  if(key===lastLog)return
  lastLog=key
  const tag='[CodeAtlas] '+s.branch+' @ '+s.target.slice(0,7)
  const counts=p.total?' · '+p.done+'/'+p.total+' files':''
  console.info(tag+' · '+p.label+counts+' · overall '+s.overall+'% · '+s.elapsed+'s · '+s.memory+' MiB RSS · cache '+s.cache.state,
    {lines:p.lines,symbols:p.symbols,references:p.links,skipped:p.skipped,roslynErrors:p.errors,
     incremental:s.incremental,unity:s.unity,peakMiB:s.peak,heapMiB:s.managed,snapshotBytes:s.cache.bytes})
  if(s.error)console.error(tag+' · Index failed. See Backend statistics.')
  if(s.cache.warning)console.warn(tag+' · '+s.cache.warning)
  if(p.number!==3||!p.errors)return
  try{
    const details=s.diagnostics?s:(await api('status',{details:true,sha:s.target})).stats
    if(details.target!==s.target||!details.diagnostics)return
    const counts=details.diagnostics.slice(0,10).map(g=>g.code+' × '+g.count).join(', ')
    console.warn(tag+' · '+p.errors+' Roslyn errors · '+counts+'. Open Partial index for examples.')
    console.table(details.diagnostics.map(({code,count})=>({code,count})))
  }catch{console.warn(tag+' · Diagnostics unavailable')}
}
async function refresh(){
  refreshTimer=undefined
  try {
    const path=status?.preview?file?.path:undefined
    const review=reviews.activeRevision()
    const update=await api('status',{
      stay:true,...(review?{review}:{}),
      details:dialog.open&&!!$('#liveStats'),
      ...(status?.preview?{preview:true,...(path?{path}:{})}:{})
    })
    if(offline){console.info('[CodeAtlas] Backend reconnected');offline=false;lastLog=''}
    if(status?.sha && (status.stats.serverId!==update.stats.serverId || update.ready && status.sha!==update.sha)){
      if(local.active())return
      if(reviews.active()){reviews.outdated();return}
      console.info('[CodeAtlas] New server or snapshot, refreshing')
      location.reload()
      return
    }
    void logProgress(update.stats)
    if(!status?.files&&!update.ready&&update.stats.error){
      // A failed preview can still include file names. Keep recovery actions
      // visible and request the full file list again on the next attempt.
      status={stats:update.stats}
    }else if(!status?.files&&update.files){
      status=update
      await start()
      await agentRoute()
    }else if(status?.preview&&update.ready){
      await finishPreview(update)
    }else if(!status?.files)status=update
    else{
      const indexFailed=!!status.stats.error!==!!update.stats.error
      status.stats=update.stats
      if(file?.pending){
        if(status.ready||path===file.path&&!file.scanned&&update.stats.fileScanned)await updateOpenFile()
        else if(indexFailed){renderPath();renderSide()}
      }
    }
    showStats()
  }catch(error){
    if(expired)return
    $('#indexed').textContent='Offline'
    if(!file){
      if(!status?.files){
        $('#initialStats').innerHTML='<div class="telemetry"><h2>Connection lost</h2>Waiting for the local backend. Reconnecting automatically…'+
          (setProjectName?diagnosticsButton():'')+'</div>'
        $('#retryIndex').hidden=false
        status=null
      }
    }
    if(!offline)console.error('[CodeAtlas] Refresh failed. Retrying…',error)
    offline=true
  }finally{
    if(!expired)refreshTimer=setTimeout(refresh,offline?3000:!status?.files||status?.preview||status?.stats?.busy?650:dialog.open?1500:4000)
  }
}
function editorMessage(message){
  code.classList.remove('lexical')
  code.innerHTML='<div class="pad muted">'+esc(message)+'</div>'
}
async function start(){
  buildTree(true)
  if(!status.stats.demo&&options.blame===undefined)blame=false
  $('#startup').hidden=true
  $('#workspace').hidden=false
  document.body.classList.remove('loading')
  if(options.size)resizeFont(0)
  tabs=status.stats.demo?['DamageService.cs','Character.cs','CombatSystem.cs'].map(pathOf).filter(Boolean):[]
  renderSide()
  const hash=new URLSearchParams(location.hash.slice(1))
  local.enable(!status.stats.demo,hash.has('local'))
  // A deep link to a review should not wait for the editor's file, Markdown
  // catalog or initial demo symbol lookup (and must survive a failed read).
  if(hash.has('pr')||hash.has('commit'))void reviews.fromLink(hash)
  const catalog=status.stats.documentsOnly?null:loadDocumentPaths(status.sha)
  if(!status.files.length)await catalog
  const initial=tabs[0]||(status.stats.documentsOnly?firstDocument(status.files):status.files[0])
  const requested=hash.get('file')
  const direct=requested&&(!isCs(requested)||status.files.includes(requested))
  if(!initial&&!direct){
    editorMessage(status.preview?'Waiting for indexable files…':'No readable C#, Markdown or assembly files in this snapshot. Try another branch or open Git history.')
    return
  }
  editorMessage('Opening file…')
  const seq=request
  try{
    const method=!direct&&status.ready&&status.stats.demo?
      (await documentFor(initial)).members.find(m=>m.declaration.kind==='Method'):null
    if(request!==seq)return
    const hit=direct?{file:hash.get('file'),line:+hash.get('line'),endLine:+hash.get('endLine'),column:+hash.get('col'),anchor:hash.get('anchor'),source:hash.get('source')==='1'||+hash.get('line')>1}:method?.declaration||{file:initial}
    await openFile(hit,true,true)
    if(revision&&hash.has('file')&&!direct)toast('Requested path is outside this index. Opened the first available file.')
    if(method&&file?.path===initial&&line===method.declaration.line)await showResults(method.declaration.id)
  }catch(error){
    if(!file)editorMessage(error.message+' Select another file in Solution.')
    console.warn('[CodeAtlas] Initial file unavailable',error)
  }
}
async function agentRoute(){
  if(!status?.files||!window.atlasPendingRoute)return
  const hash=new URLSearchParams(window.atlasPendingRoute)
  delete window.atlasPendingRoute
  if(hash.has('local')&&local.active())return local.open(hash)
  if(local.active()&&!local.close())return
  closeAssemblies()
  if(reviews.active()){reviews.close();if(reviews.active())return}
  if(dialog.open)return toast('Close the active dialog before navigating from an agent.')
  requestedAssembly=null
  if(hash.has('local'))return local.open(hash)
  if(revision)return location.assign('/#'+hash)
  if(hash.has('pr')||hash.has('commit'))return reviews.fromLink(hash)
  if(hash.has('assemblies')){
    const name=hash.get('assemblies')
    if(!status.ready){requestedAssembly=name;return}
    if(!status.stats.unityMode)return toast('Assembly graph requires Unity mode')
    return showAssemblies(name||undefined)
  }
  if(hash.has('file'))await openFile({file:hash.get('file'),line:Number(hash.get('line'))||1,
    column:Number(hash.get('col'))||1,endLine:Number(hash.get('endLine'))||undefined,source:hash.has('source')})
}
window.addEventListener('atlas-route',()=>agentRoute().catch(error=>toast(error.message)))
async function finishPreview(update){
  const extra=status.stats.documentsOnly?[]:status.files.filter(path=>!isCs(path))
  status={...status,...update,preview:false}
  status.files.push(...extra)
  documents.clear()
  symbols.clear()
  const paths=new Set(status.files)
  tabs=tabs.filter(path=>paths.has(path))
  buildTree()
  if(file&&paths.has(file.path)){
    renderSide()
    renderTabs()
    if(!file.plainText)await updateOpenFile()
  }else{
    const missing=file?.path
    if(missing){
      fileFind.close()
      cancelBlame()
      file=undefined
      selected=null
      $('#tabs').replaceChildren()
      $('#path').replaceChildren()
      $('#marks').replaceChildren()
      $('#location').replaceChildren()
      $('#cursor').textContent=''
    }
    renderSide()
    const initial=tabs[0]||(status.stats.documentsOnly?firstDocument(status.files):status.files[0])
    if(initial){
      try{await openFile({file:initial},true,true)}
      catch{if(!file)editorMessage('Could not open the file. Select another file in Solution.')}
    }else editorMessage('No files in this snapshot')
    if(missing)toast(base(missing)+' is unavailable in the completed index')
  }
  if(dialog.open&&!reviewSearch&&$('#searchScopes')){
    renderSearchScopes()
    void updateSearch()
  }
}
window.addEventListener('unhandledrejection',e=>toast(e.reason.message))
document.body.classList.add('loading')
document.fonts.load('14px JetBrains').catch(()=>{}).then(refresh)
