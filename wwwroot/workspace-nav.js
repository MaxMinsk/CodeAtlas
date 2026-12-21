// A modal dialog makes the rest of the document inert. Move the same controls
// into it so the project picker, code snapshot and tab positions stay in sync.
export function workspaceNav(icon){
  const editor=document.querySelector('body > header')
  const nav=document.createElement('div')
  nav.setAttribute('role','navigation')
  nav.className='workspaceNav'
  nav.setAttribute('aria-label','Workspace')
  const ready=document.createElement('div')
  ready.className='branchReady'
  ready.hidden=true
  ready.innerHTML=icon('circle-check')+'<span role="status"></span><button type="button">Open update</button>'
  nav.innerHTML='<strong class="brand"><img src="/atlas.svg" alt=""><span class="clip">CodeAtlas</span></strong>'+
    '<button data-action="branches" data-rv="branches" id="branchesButton" title="Browse Git branches" aria-haspopup="dialog">'+
      icon('git-branch')+'<span id="branch">Git</span>'+icon('chevron-down','small')+'</button><i></i>'+
    '<button data-rv="close" aria-label="Code" title="Code">'+icon('code-xml')+'<span>Code</span></button>'+
    '<button data-rv="local" aria-label="Local changes" title="Local changes in the checked-out worktree" hidden>'+icon('files')+'<span>Local changes</span></button>'+
    '<button data-action="reviews" data-rv="pulls" id="pulls" title="Pull requests (Alt+9)" aria-label="Pull requests"><svg aria-hidden="true" viewBox="0 0 24 24"><circle cx="6" cy="5" r="3"/><circle cx="6" cy="19" r="3"/><circle cx="18" cy="19" r="3"/><path d="M6 8v8m12 0V9a4 4 0 0 0-4-4h-2m3-3-3 3 3 3"/></svg><span>Pull requests</span></button>'+
    '<button data-action="commits" data-rv="commits" title="Commits" aria-label="Commits">'+icon('git-commit-horizontal')+'<span>Commits</span></button>'+
    '<button data-action="assemblies" data-rv="assemblies" aria-label="Assemblies" aria-keyshortcuts="Alt+6" hidden>'+icon('layers')+'<span>Assemblies</span></button>'
  const assemblies=nav.querySelector('[data-rv=assemblies]')
  function show(host=editor,view='close'){
    if(!host){nav.remove();ready.remove();return}
    for(const tab of nav.querySelectorAll('button[data-rv]:not(#branchesButton)')){
      if(tab.dataset.rv===view)tab.setAttribute('aria-current','page')
      else tab.removeAttribute('aria-current')
    }
    host.prepend(nav)
    host.after(ready)
  }
  function snapshot(name,label,sha,unityMode,ready){
    const project=nav.querySelector('.brand span')
    if(project&&name)project.textContent=project.title=name
    const branch=nav.querySelector('#branch')
    branch.textContent=label||sha?.slice(0,8)||'Git'
    const hint='Code · '+branch.textContent+(sha?' · '+sha.slice(0,8):'')
    branch.parentElement.title=hint+' — Browse branches'
    branch.parentElement.setAttribute('aria-label','Browse branches · '+hint)
    assemblies.hidden=!unityMode
    assemblies.disabled=!ready
    assemblies.title=ready?'Assembly graph · '+hint+' (Alt+6)':'Assembly graph available after indexing'
  }
  show()
  function update(label,open){
    ready.hidden=!label
    if(!label)return
    const message=ready.querySelector('span')
    if(message.textContent!==label)message.textContent=message.title=label
    ready.querySelector('button').onclick=event=>{
      event.stopPropagation()
      open()
    }
  }
  return {show,snapshot,update}
}
