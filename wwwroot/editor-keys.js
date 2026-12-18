// Keep the written shortcut in sync with the actual modifiers accepted by Code.
const mac=/Mac|iPad|iPhone/.test(globalThis.navigator?.platform||'')
export function shortcut(label){
  const single=label.replaceAll('Ctrl / ⌘','Ctrl')
  return mac?single.replace(/\b(Ctrl|Alt|Shift)(?:\+| )/g,(_,key)=>({Ctrl:'⌘',Alt:'⌥',Shift:'⇧'})[key]):single
}

// The editor has one focus target. Traverse rendered rows (skipping folded
// blocks and usage counters) rather than tabbing through every source token.
export function editorKeys(code,{move,menu,announce}){
  code.addEventListener('focus',announce)
  code.addEventListener('keydown',event=>{
    if(event.target!==code||event.defaultPrevented||event.isComposing||event.altKey||event.metaKey||event.ctrlKey)return
    const row=code.querySelector('.line.current')
    if(!row)return
    if(event.key==='F10'&&event.shiftKey||!event.shiftKey&&['Enter','ContextMenu'].includes(event.key)){
      event.preventDefault()
      menu(row)
      return
    }
    if(event.shiftKey||!['ArrowLeft','ArrowRight','ArrowDown','ArrowUp','Home','End','PageUp','PageDown'].includes(event.key))return
    event.preventDefault()
    const key=event.key
    const forward=['ArrowRight','ArrowDown','End','PageDown'].includes(key)
    let target=row
    if(key==='ArrowLeft'||key==='ArrowRight'){
      const items=[...row.querySelectorAll('[data-id]')]
      const current=items.findIndex(el=>el.classList.contains('focus'))
      const item=items[current<0?(forward?0:items.length-1):current+(forward?1:-1)]
      if(item)move(+row.dataset.line,+item.dataset.col)
      return
    }
    if(key==='Home'||key==='End'){
      target=forward?code.lastElementChild:code.querySelector('.line')
    }else{
      const distance=key.startsWith('Page')?Math.max(1,code.clientHeight-row.offsetHeight):1
      const direction=forward?'nextElementSibling':'previousElementSibling'
      let next=row
      while((next=next[direction])){
        if(!next.dataset.line)continue
        target=next
        if(Math.abs(row.offsetTop-target.offsetTop)>=distance)break
      }
    }
    move(+target.dataset.line)
  })
}
