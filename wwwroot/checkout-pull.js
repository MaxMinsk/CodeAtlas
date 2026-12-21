export function checkoutPull({modal,dialog,esc,toast,revision,revisionBranch,getStatus}){
  const button=document.querySelector('#checkoutPull')
  let checkout,pending=false
  function update(info){
    if(info)checkout=info
    const snapshot=getStatus(),view=revision?revisionBranch:snapshot?.stats?.branch
    button.hidden=!checkout||!snapshot?.stats.canFetch||!view||
      checkout.branch.startsWith('detached@')||!(view==='HEAD'||view===checkout.branch)
    button.disabled=pending||!snapshot?.ready
    if(!button.hidden)button.title='Pull '+checkout.branch+' · fast-forward only'
  }
  async function open(){
    if(button.hidden||pending||button.disabled)return
    const snapshot=getStatus(),branch=checkout.branch
    const send=async(path,body)=>{
      const response=await fetch('/api/'+path,{method:'POST',
        headers:{'Content-Type':'application/json','X-CodeAtlas-Session':snapshot.stats.serverId},
        body:JSON.stringify(body)})
      const result=await response.json().catch(()=>null)
      if(!response.ok||!result)throw Error(result?.error||'Could not update the checkout. Refresh and check Git status.')
      return result
    }
    const request={branch,sha:snapshot.sha}
    pending=true
    update()
    modal('Pull current branch','<div class="checkoutPrompt" role="status">Checking local files and upstream…</div>')
    const box=dialog.querySelector('.checkoutPrompt')
    const active=()=>dialog.open&&box.isConnected
    function done(){pending=false;update()}
    function report(message){if(active())box.textContent=message;else toast(message)}
    try{
      const plan=await send('branches/pull',request)
      if(!active()){done();return}
      box.innerHTML='Update <code>'+esc(plan.branch)+'</code> from <code>'+esc(plan.upstream)+'</code>?'+
        '<p>This will update files on disk. Only a fast-forward is allowed. Local changes or diverged branches will stop the pull.</p>'+
        '<div class="branchFetch"><button data-cancel>Cancel</button><button data-pull>Pull fast-forward</button></div>'
      done()
      box.querySelector('[data-cancel]').onclick=()=>dialog.close()
      box.querySelector('[data-pull]').onclick=async()=>{
        if(pending)return
        pending=true
        update()
        box.textContent='Fetching '+plan.upstream+'…'
        try{
          const reply=await send('branches/pull',{...request,upstream:plan.upstream})
          if(reply.result!=='updated'){
            report(reply.result==='ahead'?'Your branch is ahead of its upstream.':'Already up to date.')
            return
          }
          if(revision&&active()){
            report('Pulled '+reply.sha.slice(0,8)+'. Opening the updated branch…')
            const query=new URLSearchParams({sha:snapshot.sha,id:reply.sha,branch,remote:false})
            const next=await send('revision?'+query,{})
            if(next.sha===reply.sha&&active()){
              const url=new URL(location.href)
              url.searchParams.set('revision',reply.sha)
              location.assign(url)
            }
          }else report('Pulled '+reply.sha.slice(0,8)+'. Choose Open update when the new index is ready.')
        }catch(error){report(error.message)}
        finally{done()}
      }
      box.querySelector('[data-cancel]').focus()
    }catch(error){report(error.message);done()}
  }
  return {open,update}
}
