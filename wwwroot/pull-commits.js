import {avatar} from './avatars.js'

// Fetch the history only when the picker opens. The provider checks both
// the current PR head and membership again when a commit is selected.
export function pickPullCommit(root,{number,current,load,choose,esc,icon}){
  const dialog=document.createElement('dialog')
  dialog.className='rv-commits'
  dialog.setAttribute('aria-labelledby','rv-commits-title')
  dialog.innerHTML='<div class="bar"><strong id="rv-commits-title">Commits in #'+Number(number)+'</strong>'+
    '<div class="spacer"></div><button type="button" aria-label="Close commits">'+icon('x')+'</button></div>'+
    '<button class="rv-commit-all" type="button" aria-current="'+!current+'">'+icon('git-branch')+
    'All changes <small>Full PR diff and comments</small></button>'+
    '<div class="rv-commit-list"></div><div class="rv-commit-footer" role="status"></div>'
  root.append(dialog)
  const list=dialog.querySelector('.rv-commit-list')
  const footer=dialog.querySelector('.rv-commit-footer')
  const controller=new AbortController()
  dialog.onclose=()=>{controller.abort();dialog.remove()}
  dialog.oncancel=e=>e.stopPropagation()
  dialog.onclick=e=>{e.stopPropagation();if(e.target===dialog)dialog.close()}
  dialog.querySelector('.bar button').onclick=()=>dialog.close()
  function select(id){
    dialog.close()
    if(id!==current)choose(id)
  }
  dialog.querySelector('.rv-commit-all').onclick=()=>select(undefined)
  dialog.showModal()
  async function page(n){
    footer.innerHTML='<div class="rv-busy">Loading commits…</div>'
    let next=n+1
    try{
      const data=await load(n,controller.signal)
      if(!dialog.open)return
      for(const entry of data.items){
        const button=document.createElement('button')
        button.type='button'
        button.dataset.commitId=entry.sha
        button.setAttribute('aria-current',entry.sha===current)
        button.title=entry.message
        button.innerHTML=avatar(entry.author,entry.avatarId)+'<span><strong class="clip">'+
          esc(entry.message.split('\n')[0]||'(no subject)')+'</strong><small class="clip">'+
          esc(entry.author||'Unknown author')+' · '+esc(entry.date.slice(0,10))+'</small></span><code>'+
          esc(entry.sha.slice(0,8))+'</code>'
        button.onclick=()=>select(entry.sha)
        list.append(button)
        if(entry.sha===current)button.scrollIntoView({block:'nearest'})
      }
      const count=list.childElementCount
      footer.textContent=count+(count===1?' commit':' commits')+
        (data.truncated?' · GitHub returned a limited history.':' · Oldest first')
      if(!data.more)return
    }catch(error){
      if(!dialog.open)return
      footer.textContent=error.message
      next=n
    }
    const more=document.createElement('button')
    more.type='button'
    more.textContent=next===n?'Retry':'Load more'
    more.onclick=()=>page(next)
    footer.append(more)
  }
  void page(1)
}
