// Keep the file list a single Tab stop. Selection in the diff and keyboard
// focus in the tree are independent until a file is opened.
export function reviewFocus(root,toggleViewed){
  const find=s=>root.querySelector(s)
  const items='[data-rvfile],[data-rvdir],.sd-tree summary,.sd-entry'
  const visible=b=>b&&!b.closest('[hidden]')&&(!b.matches('.sd-entry')||b.closest('details').open)
  const list=()=>find('.rv-filelist')
  function target(){
    return find('.rv-filelist [tabindex="0"]')
  }
  function setTarget(b,move=false){
    const old=target()
    if(old&&old!==b)old.tabIndex=-1
    if(!b)return
    b.tabIndex=0
    if(move){
      b.focus({preventScroll:true})
      b.scrollIntoView({block:'nearest'})
    }
  }
  function current(){
    let b=find('.rv-filelist [aria-current="true"]')
    while(b?.closest('[hidden]'))b=b.closest('[hidden]').previousElementSibling
    return b??list()?.querySelector(items)
  }
  function sync(reset=false){
    const tree=list()
    if(!tree)return
    for(const el of tree.querySelectorAll(reset?'button,summary':'.sd-tree button,.sd-tree summary'))el.tabIndex=-1
    const active=document.activeElement
    setTarget(tree.contains(active)&&active.matches(items)&&visible(active)?active:current())
  }
  function changes(){
    const el=find('.rv-active-file .rd-scroll:not([inert]),.rv-active-file .rd-reveal-file:not([hidden]),.rv-diff.rd-host .rd-scroll:not([inert]),.rv-diff.rd-host .rd-reveal-file:not([hidden])')||
      find('.rv-stream,.rv-diff button')
    el?.focus({preventScroll:true})
  }
  function cycle(reverse){
    const panels=[find('.rv-row.rv-current')||find('.rv-row'),target(),find('.rv-diff')].filter(el=>el?.getClientRects().length)
    if(!panels.length)return
    const i=panels.findIndex(el=>el.parentElement.contains(document.activeElement)&&
      (el.matches('.rv-row')||el.contains(document.activeElement)))
    const el=i<0?panels.at(reverse?-1:0):panels[(i+(reverse?-1:1)+panels.length)%panels.length]
    if(el.matches('.rv-diff'))changes()
    else el.focus()
  }
  root.addEventListener('focusin',e=>{
    if(e.target.closest('.rv-filelist')&&e.target.matches(items))setTarget(e.target)
  })
  root.addEventListener('keydown',e=>{
    if(e.defaultPrevented||e.isComposing||e.ctrlKey||e.metaKey||e.altKey||e.target.closest('dialog')!==root)return
    if(e.key==='F6'){
      e.preventDefault()
      cycle(e.shiftKey)
      return
    }
    const tree=list(),b=e.target
    if(!tree?.contains(b))return
    if(e.code==='KeyV'){
      e.preventDefault()
      const index=b.dataset.rvfile??b.dataset.viewed
      if(index==null||e.repeat)return
      const before=[...tree.querySelectorAll('[data-rvfile]')].filter(visible)
      const pos=before.findIndex(el=>el.dataset.rvfile===index)
      toggleViewed(+index)
      const after=[...tree.querySelectorAll('[data-rvfile]')].filter(visible)
      const next=after.find(el=>el.dataset.rvfile===index)||after[Math.min(pos,after.length-1)]
      if(next)setTarget(next,true)
      else find('[data-rv="hide-viewed"]')?.focus()
      return
    }
    if(!['ArrowDown','ArrowUp','ArrowLeft','ArrowRight','Home','End'].includes(e.key))return
    e.preventDefault()
    const entries=[...tree.querySelectorAll(items)].filter(visible)
    const here=b.matches('.rv-check')?b.previousElementSibling:b
    const pos=entries.indexOf(here)
    let next
    if(e.key==='ArrowDown')next=entries[pos+1]
    if(e.key==='ArrowUp')next=entries[pos-1]
    if(e.key==='Home')next=entries[0]
    if(e.key==='End')next=entries.at(-1)
    if(e.key==='ArrowRight'||e.key==='ArrowLeft'){
      const right=e.key==='ArrowRight'
      const folder=here.matches('[data-rvdir]'),summary=here.matches('summary')
      if(folder||summary){
        const expanded=folder?here.getAttribute('aria-expanded')==='true':here.parentElement.open
        if(expanded!==right)return here.click()
        if(right)next=entries[pos+1]
      }
      if(!right)next=here.matches('.sd-entry')?here.closest('details').querySelector('summary'):
        here.closest('.rv-folder')?.previousElementSibling
    }
    if(next)setTarget(next,true)
  })
  return {sync,changes}
}
