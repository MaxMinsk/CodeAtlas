// Only the native launcher owns paths, credentials and project configuration.
export function projectMenu({icon,esc}){
  const invoke=window.__TAURI__?.core?.invoke
  if(!invoke)return null
  const brand=document.querySelector('header .brand')
  const trigger=document.createElement('button')
  trigger.className='projectPicker'
  trigger.title='Open or switch projects (Ctrl / ⌘ O)'
  trigger.setAttribute('aria-haspopup','dialog')
  trigger.innerHTML=brand.querySelector('img').outerHTML+'<strong class="clip">Projects</strong>'+icon('chevron-down','small')
  brand.replaceWith(trigger)
  const dialog=document.createElement('dialog')
  dialog.id='switchProjects'
  dialog.setAttribute('aria-label','Open or switch projects')
  document.body.append(dialog)
  let owner,projects=[],current=0,loading=false,generation=0
  function rows(){return [...dialog.querySelectorAll('button:not(:disabled)')]}
  function select(index,scroll=false){
    const list=rows()
    current=list.length?(index+list.length)%list.length:0
    list.forEach((el,i)=>el.classList.toggle('chosen',i===current))
    if(scroll)list[current]?.scrollIntoView({block:'nearest'})
  }
  function render(){
    const term=dialog.querySelector('input').value.trim().toLowerCase()
    const filtered=projects.filter(p=>(p.name+' '+p.branch).toLowerCase().includes(term))
    const list=dialog.querySelector('.recentProjects')
    list.innerHTML=filtered.map(p=>`<button data-project="${esc(p.id)}" ${p.active?'disabled':''}>
      <span class="repoMark">${esc([...p.name][0]?.toUpperCase()||'·')}</span>
      <span class="repoInfo"><strong class="clip">${esc(p.name)}</strong><small>${icon('git-branch','small')}<span class="clip">${esc(p.branch)}</span></small></span>
      ${p.active?'<span>Current</span>':p.running?'<span class="repoLive">Open</span>':''}</button>`).join('')||
      '<p>'+(term?'No matching projects':'No recent projects')+'</p>'
    select(term&&filtered.some(p=>!p.active)?2:0)
  }
  function error(reason){
    const note=dialog.querySelector('[role=status]')
    note.hidden=false
    note.textContent=typeof reason==='string'?reason:'Could not reach the desktop launcher.'
  }
  async function show(from){
    if(dialog.open)return
    const seq=++generation
    owner=from
    owner.setAttribute('aria-expanded','true')
    const rect=from.getBoundingClientRect()
    dialog.style.left=Math.max(6,Math.min(rect.left,innerWidth-366))+'px'
    dialog.style.top=Math.max(rect.bottom+6,48)+'px'
    dialog.innerHTML=`<label>${icon('search')}<input type="search" placeholder="Search recent projects" aria-label="Search recent projects" autocomplete="off" autofocus><kbd>Esc</kbd></label>
      <button data-show="folder">${icon('folder-open')}Open folder…</button>
      <button data-show="clone">${icon('git-fork')}Clone from GitHub…</button>
      <h3>Recent projects</h3>
      <div class="recentProjects"><p>Loading…</p></div>
      <p role="status" hidden></p>
      <button data-show="projects">${icon('folders')}Manage projects…</button>`
    dialog.showModal()
    const input=dialog.querySelector('input')
    input.focus()
    input.oninput=render
    select(0)
    try{
      const result=await invoke('project_switcher')
      if(seq!==generation||!dialog.open)return
      projects=result.projects
      render()
    }catch(reason){if(seq===generation&&dialog.open)error(reason)}
  }
  dialog.addEventListener('close',()=>{
    owner?.setAttribute('aria-expanded','false')
    generation++
    projects=[]
    dialog.replaceChildren()
  })
  document.addEventListener('click',event=>{
    const picker=event.target.closest('.projectPicker')
    if(picker){event.stopPropagation();void show(picker)}
  },true)
  document.addEventListener('keydown',event=>{
    if((event.metaKey||event.ctrlKey)&&event.code==='KeyO'&&!event.altKey&&!event.shiftKey){
      event.preventDefault()
      event.stopImmediatePropagation()
      if(dialog.open)dialog.close()
      else void show(document.querySelector('#reviews[open] .projectPicker')||trigger)
    }
  },true)
  dialog.addEventListener('keydown',event=>{
    event.stopPropagation()
    const active=rows().indexOf(document.activeElement)
    if(event.key==='ArrowDown'||event.key==='ArrowUp'){
      event.preventDefault()
      select((active<0?current:active)+(event.key==='ArrowDown'?1:-1),true)
      dialog.querySelector('input').focus()
    }
    if(event.key==='Enter'&&active<0){
      event.preventDefault()
      if(!event.target.value?.trim()||rows()[current]?.hasAttribute('data-project'))rows()[current]?.click()
    }
  })
  dialog.addEventListener('pointermove',event=>{
    const i=rows().indexOf(event.target.closest('button'))
    if(i!==-1&&i!==current)select(i)
  })
  dialog.addEventListener('click',async event=>{
    event.stopPropagation()
    if(event.target===dialog){
      const box=dialog.getBoundingClientRect()
      if(event.clientX<box.left||event.clientX>box.right||event.clientY<box.top||event.clientY>box.bottom)dialog.close()
      return
    }
    const button=event.target.closest('button')
    if(!button||loading||button.disabled)return
    loading=true
    const seq=generation
    const notice=dialog.querySelector('[role=status]')
    notice.textContent='Opening…'
    notice.hidden=false
    try{
      if(button.dataset.project)await invoke('switch_project',{id:button.dataset.project})
      else await invoke('show_projects',{action:button.dataset.show})
      if(seq===generation)dialog.close()
    }catch(reason){if(seq===generation&&dialog.open)error(reason)}
    finally{loading=false}
  })
  return name=>{
    trigger.querySelector('strong').textContent=name
    trigger.setAttribute('aria-label','Switch project · '+name)
  }
}
