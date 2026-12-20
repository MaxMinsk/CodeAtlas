import {shortcut} from './editor-keys.js'

// A diff can contain several files and share the page with a different Code
// snapshot. Keep the small file-local tables with their rendered containers.
const tables=new WeakMap()
export function bindTypeHints(container,{hints,signatures}){
  tables.set(container,{hints,signatures})
}

function part(parent,cls,text){
  const span=document.createElement('span')
  span.className=cls
  span.textContent=text
  parent.append(span)
  return span
}

function renderLink(tip,token){
  const {mdDestination,mdCaption}=token.dataset
  if(mdCaption)part(tip,'type-label',mdCaption)
  part(tip,'link-destination',mdDestination)
}

export function installHover(){
  let active,timer,tip
  function hide(){
    clearTimeout(timer)
    if(active?.getAttribute('aria-describedby')==='type-tip')active.removeAttribute('aria-describedby')
    tip?.remove()
    tip=active=null
  }
  function renderType(token){
    const table=tables.get(token.closest('#code,.rd-code'))
    const hint=table?.hints?.[Number(token.dataset.typeHint)-1]
    if(!hint?.type)return
    const method=token.classList.contains('method')
    const signature=hint.signature||table.signatures?.[token.dataset.id??token.dataset.hintId]
    const heading=part(tip,'type-heading','')
    part(heading,'type-label',method?'Returns':'Type')
    part(heading,'type',hint.type)
    if(signature){
      const value=signature.startsWith(hint.type+' ')?signature.slice(hint.type.length+1):signature
      const line=part(tip,'type-signature','')
      const name=token.textContent.replace(/^@/,'')
      // The containing type can start with the same name, e.g. RunTools.Run().
      let at=name?value.indexOf(name):-1
      while(at>=0 && ((at>0&&!'. @'.includes(value[at-1])) ||
            (method&&!['(','<'].includes(value[at+name.length]))))
        at=value.indexOf(name,at+1)
      if(at<0)line.textContent=value
      else{
        line.append(value.slice(0,at))
        part(line,'method',name)
        line.append(value.slice(at+name.length))
      }
    }
    if(token.matches('[data-id],.rd-symbol'))
      part(tip,'type-actions',shortcut('Ctrl+Click for declaration · Alt+Click for usages'))
  }
  function show(token,x,y){
    if(!token.isConnected||!token.matches(':hover'))return hide()
    tip=document.createElement('div')
    tip.className='type-tip'
    tip.id='type-tip'
    tip.setAttribute('role','tooltip')
    if(token.dataset.mdDestination)renderLink(tip,token)
    else renderType(token)
    if(!tip.childElementCount)return hide()
    token.setAttribute('aria-describedby',tip.id)
    // Review and History are modal dialogs in the browser's top layer.
    const host=token.closest('dialog')||document.body
    host.append(tip)
    const box=tip.getBoundingClientRect()
    const row=Array.from(token.getClientRects()).find(r=>r.top<=y&&r.bottom>=y)||token.getBoundingClientRect()
    const top=row.bottom+7+box.height<=innerHeight-8?row.bottom+7:row.top-7-box.height
    tip.style.left=Math.max(8,Math.min(x-12,innerWidth-box.width-8))+'px'
    tip.style.top=Math.max(8,top)+'px'
  }
  document.addEventListener('pointerover',e=>{
    if(e.pointerType==='touch'||e.buttons)return
    const token=e.target instanceof Element?e.target.closest('[data-type-hint],.md-document a[data-md-destination]'):null
    if(token===active)return
    hide()
    if(!token)return
    active=token
    const {clientX,clientY}=e
    timer=setTimeout(()=>show(token,clientX,clientY),300)
  })
  document.addEventListener('pointerout',e=>{
    if(active&&!active.contains(e.relatedTarget))hide()
  })
  for(const event of ['scroll','pointerdown','keydown','close'])document.addEventListener(event,hide,true)
  window.addEventListener('blur',hide)
  window.addEventListener('resize',hide)
}
