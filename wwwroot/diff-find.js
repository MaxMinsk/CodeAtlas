import {findMatches,lineRanges} from './file-find.js'

// Only one active find across the mounted files in a review stream. The
// source comes from the verified comparison, never a scrape of visible DOM.
let active
export function diffFind({toolbar,scroller,vertical,search,file,rows,smart,goToLine,current,signal,sides}) {
  const bar=document.createElement('div')
  bar.className='rd-find'
  bar.setAttribute('role','search')
  bar.hidden=true
  bar.innerHTML='<input type="search" maxlength="500" autocomplete="off">'+
    '<select aria-label="Search side"><option value="RIGHT"></option><option value="LEFT"></option></select>'+
    '<span class="rd-find-scope"></span><span role="status"></span>'+
    '<button type="button" aria-label="Match case" aria-pressed="false">Aa</button>'+
    '<button type="button" aria-label="Previous match (Shift+Enter)">↑</button>'+
    '<button type="button" aria-label="Next match (Enter)">↓</button>'+
    '<button type="button" aria-label="Close find (Esc)">×</button>'
  const input=bar.querySelector('input'),side=bar.querySelector('select')
  const [scope,status]=bar.querySelectorAll('span')
  const [matchCase,prev,next,dismiss]=bar.querySelectorAll('button')
  const path=file.path.split('/').pop()
  input.placeholder='Find in '+path
  input.setAttribute('aria-label',input.placeholder)
  for (const option of side.options) {
    const column=option.value.toLowerCase()
    option.textContent=sides[column]
    option.title=[sides[column],sides[column+'Detail']].filter(Boolean).join(' · ')
    option.disabled=!rows.some(row=>row[column])
  }
  for (const b of bar.querySelectorAll('button')) b.title=b.getAttribute('aria-label')
  toolbar.append(bar)

  const registry=globalThis.CSS?.highlights
  let matches,index=-1,version=0,anchor
  function clear(){
    version++
    if (active?.deref()===close) {
      registry?.delete('diff-match')
      registry?.delete('diff-current')
    }
  }
  async function choose(n) {
    clear()
    const {count,rows}=matches
    prev.disabled=next.disabled=!count
    index=count?(n+count)%count:-1
    status.textContent=count?(index+1)+' / '+count:input.value?'No results':''
    status.classList.toggle('rd-find-miss',!!input.value&&!count)
    if (!count) return
    for (const [line,row] of rows) {
      if (index>=row.first+row.columns.length) continue
      const id=version
      const node=await goToLine(line,side.value,{find:true})
      if (!node || id!==version) return
      requestAnimationFrame(()=>{
        if (id!==version || !node.isConnected) return
        const results=registry&&new Highlight(),selected=registry&&new Highlight()
        // Limit range creation for minified files and one-character queries.
        const start=Math.max(0,index-row.first-512)
        const slice={first:row.first+start,columns:row.columns.slice(start,start+1024)}
        lineRanges(node.querySelector('.rd-code'),slice,input.value.length,(i,range)=>{
          if (i!==index) {results?.add(range);return}
          selected?.add(range)
          const hit=range.getBoundingClientRect(),bounds=scroller.getBoundingClientRect()
          if (hit.left<bounds.left||hit.right>bounds.right)
            scroller.scrollLeft+=hit.left-bounds.left-scroller.clientWidth*.2
          const view=vertical.getBoundingClientRect()
          const header=scroller.querySelector('.rd-column-labels')?.getBoundingClientRect().bottom||0
          if (hit.top<Math.max(view.top,toolbar.getBoundingClientRect().bottom,header)||hit.bottom>view.bottom)
            vertical.scrollTop+=hit.top-view.top-vertical.clientHeight*.5
        })
        registry?.set('diff-match',results)
        registry?.set('diff-current',selected)
      })
      return
    }
  }
  function update() {
    if (bar.hidden) return
    const source=smart?.source(side.value)
    scope.textContent=source?'Full file':'Patch only'
    const column=side.value==='LEFT'?'left':'right'
    // Patch coordinates are absolute and may be sparse. Avoid allocating a
    // line array as large as the final line number supplied by the provider.
    const text=source||{forEach(visit){
      for (const row of rows) if (row[column]) visit(row.text,row[column]-1)
    }}
    matches=findMatches(text,input.value,matchCase.getAttribute('aria-pressed')==='true',{line:anchor?.[column]||1,col:1})
    choose(matches.first)
  }
  function open(){
    const previous=active?.deref()
    if (previous!==close) previous?.()
    active=new WeakRef(close)
    if (bar.hidden){
      anchor=current()?.row
      const preferred=current()?.side==='LEFT'?1:0
      side.selectedIndex=side.options[preferred].disabled?1-preferred:preferred
    }
    const sel=window.getSelection()
    const text=sel&&!sel.isCollapsed&&scroller.contains(sel.anchorNode)?sel.toString():''
    if (text&&text.length<=input.maxLength&&!/[\r\n]/.test(text)) {
      input.value=text
      sel.removeAllRanges()
    }
    bar.hidden=false
    search.setAttribute('aria-expanded','true')
    input.focus({preventScroll:true})
    input.select()
    update()
  }
  function close(focus=false){
    if (bar.hidden) return
    clear()
    if (active?.deref()===close) active=null
    bar.hidden=true
    search.setAttribute('aria-expanded','false')
    matches=null
    if(focus)scroller.focus({preventScroll:true})
  }
  signal?.addEventListener('abort',()=>close(),{once:true})
  input.oninput=update
  side.onchange=()=>{update();input.focus({preventScroll:true})}
  bar.onkeydown=event=>{
    if (event.isComposing) return
    event.stopPropagation()
    if (event.key==='Escape') {event.preventDefault();close(true)}
    if ((event.metaKey||event.ctrlKey)&&event.key.toLowerCase()==='f') {event.preventDefault();open()}
    if (event.target!==input||!['Enter','ArrowUp','ArrowDown'].includes(event.key)) return
    event.preventDefault()
    choose(index+(event.key==='ArrowUp'||event.key==='Enter'&&event.shiftKey?-1:1))
  }
  matchCase.onclick=()=>{
    matchCase.setAttribute('aria-pressed',String(matchCase.getAttribute('aria-pressed')!=='true'))
    update()
    input.focus({preventScroll:true})
  }
  prev.onclick=()=>{choose(index-1);input.focus({preventScroll:true})}
  next.onclick=()=>{choose(index+1);input.focus({preventScroll:true})}
  dismiss.onclick=()=>close(true)
  return {open,close,update,visible:()=>!bar.hidden}
}
