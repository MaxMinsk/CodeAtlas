// Match the same UTF-16 offsets used by the source tokens. A literal regexp
// avoids changing column numbers when case conversion expands a character.
export function findMatches(lines,query,sensitive=false,anchor={line:1,col:1}){
  const rows=new Map()
  let count=0,first=-1
  if(query){
    const pattern=new RegExp(query.replace(/[.*+?^$()|[\]{}\\]/g,'\\$&'),sensitive?'gu':'giu')
    lines.forEach((text,i)=>{
      let row
      for(const match of text.matchAll(pattern)){
        if(!row){
          row={first:count,columns:[]}
          rows.set(i+1,row)
        }
        row.columns.push(match.index)
        if(first===-1&&(i+1>anchor.line||i+1===anchor.line&&match.index+1>=anchor.col))first=count
        count++
      }
    })
  }
  return {rows,count,first:first<0&&count?0:first}
}

// Walk only text in the source cell. A match can cross several syntax tokens.
// Ranges leave the original markup, click targets and selections intact.
export function lineRanges(pre,row,length,visit){
  const walker=document.createTreeWalker(pre,NodeFilter.SHOW_TEXT)
  const nextText=()=>/** @type {Text|null} */(walker.nextNode())
  let node=nextText(),offset=0
  function seek(position,start=false){
    while(node&&(start?offset+node.length<=position:offset+node.length<position)){
      offset+=node.length
      node=nextText()
    }
    return node
  }
  for(let i=0;i<row.columns.length;i++){
    const start=row.columns[i],end=start+length
    if(!seek(start,true))return
    const range=document.createRange()
    range.setStart(node,start-offset)
    if(!seek(end))return
    range.setEnd(node,end-offset)
    visit(row.first+i,range)
  }
}

export function createFileFind({code,getFile,cursor,showSource,visit}){
  const bar=document.getElementById('fileFind')
  const button=id=>/** @type {HTMLButtonElement} */(bar.querySelector('#'+id))
  const input=bar.querySelector('input'),label=bar.querySelector('[role=status]')
  const prev=button('findPrev'),next=button('findNext')
  const matchCase=button('findCase')
  let matches,active=-1,anchor,frame
  const registry=globalThis.CSS?.highlights
  function clear(){
    cancelAnimationFrame(frame)
    registry?.delete('file-result')
    registry?.delete('file-current')
  }
  // Large files can have thousands of hits. Allocate browser ranges only
  // for the visible rows, even though navigation covers the entire file.
  function paint(){
    clear()
    if(!matches?.count||!registry)return
    const results=new Highlight(),current=new Highlight()
    const rows=code.children,bounds=code.getBoundingClientRect()
    let lo=0,hi=rows.length
    while(lo<hi){
      const mid=(lo+hi)>>1
      if(rows[mid].getBoundingClientRect().bottom<bounds.top)lo=mid+1
      else hi=mid
    }
    for(let i=lo;i<rows.length;i++){
      if(rows[i].getBoundingClientRect().top>bounds.bottom)break
      let row=matches.rows.get(+rows[i].dataset.line)
      if(!row)continue
      // A minified JSON file may put the entire document on a single line.
      // Keep navigation exact without allocating a DOM Range per character.
      if(row.columns.length>1024){
        const start=Math.max(0,Math.min(active-row.first-512,row.columns.length-1024))
        row={first:row.first+start,columns:row.columns.slice(start,start+1024)}
      }
      lineRanges(rows[i].querySelector('pre'),row,input.value.length,
        (index,range)=>(index===active?current:results).add(range))
    }
    registry.set('file-result',results)
    registry.set('file-current',current)
  }
  function refresh(){
    if(bar.hidden)return
    cancelAnimationFrame(frame)
    frame=requestAnimationFrame(paint)
  }
  code.addEventListener('scroll',refresh)
  new ResizeObserver(refresh).observe(code)
  function select(index){
    const {count,rows}=matches
    prev.disabled=next.disabled=!count
    active=count?(index+count)%count:-1
    label.textContent=count?(active+1)+' / '+count:input.value?'No matches':''
    label.classList.toggle('miss',!!input.value&&!count)
    clear()
    if(!count)return
    for(const [line,row] of rows){
      if(active>=row.first+row.columns.length)continue
      const column=row.columns[active-row.first]
      visit(line,column+1)
      const pre=code.querySelector('[data-line="'+line+'"] pre')
      if(!pre)return
      lineRanges(pre,{first:active,columns:[column]},input.value.length,(_,range)=>{
        const box=range.getBoundingClientRect(),view=code.getBoundingClientRect()
        if(box.top<view.top||box.bottom>view.top+code.clientHeight)
          code.scrollTop+=box.top-view.top-code.clientHeight*.4
        if(box.left<view.left||box.right>view.left+code.clientWidth)
          code.scrollLeft+=box.left-view.left-code.clientWidth*.2
        if(!registry){
          const selection=window.getSelection()
          selection.removeAllRanges()
          selection.addRange(range)
        }
      })
      refresh()
      break
    }
  }
  function update(){
    matches=findMatches(getFile().lines,input.value,matchCase.getAttribute('aria-pressed')==='true',anchor)
    select(matches.first)
  }
  function open(){
    const selection=window.getSelection()
    const text=selection&&!selection.isCollapsed&&document.querySelector('#viewport').contains(selection.anchorNode)
      ?selection.toString():''
    showSource()
    if(text&&text.length<=input.maxLength&&!/[\r\n]/.test(text))input.value=text
    if(text)selection.removeAllRanges()
    bar.hidden=false
    anchor=cursor()
    input.focus()
    input.select()
    update()
  }
  function close(focus=false){
    if(bar.hidden)return
    bar.hidden=true
    matches=null
    clear()
    if(focus)code.focus({preventScroll:true})
  }
  input.addEventListener('input',update)
  input.addEventListener('keydown',event=>{
    if(event.isComposing||!['Enter','ArrowDown','ArrowUp'].includes(event.key))return
    event.preventDefault()
    select(active+(event.key==='ArrowUp'||event.key==='Enter'&&event.shiftKey?-1:1))
  })
  matchCase.onclick=()=>{
    matchCase.setAttribute('aria-pressed',String(matchCase.getAttribute('aria-pressed')!=='true'))
    input.focus()
    update()
  }
  prev.onclick=()=>{select(active-1);input.focus()}
  next.onclick=()=>{select(active+1);input.focus()}
  button('findClose').onclick=()=>close(true)
  return {open,close,refresh,visible:()=>!bar.hidden,query:()=>bar.hidden?'':input.value}
}
