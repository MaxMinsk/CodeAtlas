export const quiet=note=>note.otherBranch||note.resolved||note.status==='archived'
export const threadLabel=note=>note.otherBranch?'Earlier branch':note.resolved?'Resolved':note.status==='archived'?'History':
  note.status==='waiting'?(note.replies?.at(-1)&&!note.replies.at(-1).fromUser?'Agent replied':'Code changed'):'Awaiting agent'

export function discussionDialog({notes,path,line,end=line,branch,esc,save,host=document.body}){
  const dialog=document.createElement('dialog')
  dialog.className='lc-thread'
  dialog.setAttribute('aria-label','Local discussion')
  const reply=notes.length>0
  const history=notes.map(note=>'<article><small>'+esc(note.branch||'Earlier branch')+' · '+esc(note.head.slice(0,8))+' · '+
    threadLabel(note)+(note.outdated?' · Outdated':'')+'</small><pre>'+esc(note.text)+'</pre><p><b>You</b> '+esc(note.body)+'</p>'+
    (note.replies||[]).map(r=>'<p><b>'+(r.fromUser?'You':'Agent')+'</b> '+esc(r.body)+'</p>').join('')+'</article>').join('')
  dialog.innerHTML='<form><h2>Local discussion</h2><small>'+esc(path)+' · L'+line+(end>line?'–'+end:'')+'</small>'+
    '<section>'+history+'</section>'+
    (notes.length>1?'<select aria-label="Reply to">'+notes.map((n,i)=>'<option value="'+i+'">'+esc(n.body.slice(0,80))+'</option>').join('')+'</select>':'')+
    '<textarea rows="4" maxlength="16000" required aria-label="Local comment" placeholder="'+(reply?'Reply to agent':'Ask a question, then ask your agent in chat to answer it.')+'"></textarea>'+
    '<small>Only on this computer · '+esc(branch)+'</small><small role="alert"></small>'+
    '<footer><button type="button">Cancel</button><button type="submit">'+(reply?'Reply to agent':'Save question')+'</button></footer></form>'
  const form=dialog.querySelector('form'),area=form.querySelector('textarea')
  const submit=form.querySelector('[type=submit]')
  form.querySelector('[type=button]').onclick=()=>{if(!submit.disabled)dialog.close()}
  dialog.oncancel=e=>{if(submit.disabled)e.preventDefault()}
  dialog.onkeydown=e=>{
    e.stopPropagation()
    if((e.metaKey||e.ctrlKey)&&e.key==='Enter')form.requestSubmit()
  }
  dialog.onclose=()=>dialog.remove()
  form.onsubmit=async e=>{
    e.preventDefault()
    if(!area.value.trim()||submit.disabled)return
    submit.disabled=area.disabled=true
    try{
      await save(area.value,notes[Number(form.querySelector('select')?.value||0)])
      dialog.close()
    }catch(err){
      submit.disabled=area.disabled=false
      form.querySelector('[role=alert]').textContent=err.message
    }
  }
  host.append(dialog)
  dialog.showModal()
  area.focus()
}

function locate(note,lines){
  const text=note.text.split('\n')
  const matches=i=>text.every((s,j)=>lines[i+j]===s)
  if(matches(note.line-1))return note.line
  let found=0
  if(note.text.trim())for(let i=0;i<lines.length;i++){
    if(!matches(i))continue
    if(found)return 0
    found=i+1
  }
  return found
}

export function codeDiscussions({code,esc,getStatus,toast}){
  let doc,version=0,enabled=false,checkAgain
  document.addEventListener('visibilitychange',()=>{
    if(!document.hidden&&code.querySelector('.lc-marker'))void refresh()
  })
  async function post(action,path,data={}){
    const response=await fetch('/api/local',{method:'POST',
      headers:{'Content-Type':'application/json','X-CodeAtlas-Session':getStatus().stats.serverId},
      body:JSON.stringify({action,path,...data})})
    const result=await response.json().catch(()=>null)
    if(!response.ok)throw Error(result?.error||'Local review unavailable. Refresh to retry.')
    return result
  }
  async function open(file,line,end,notes=[]){
    const sourceSha=getStatus().sha
    try{
      const {head,branch}=await post('checkout',file.path)
      if(file!==doc||sourceSha!==getStatus().sha)return
      discussionDialog({notes,path:file.path,line,end,branch,esc,async save(body,note){
        if(note)await post('respond',file.path,{head,branch,id:note.id,body})
        else await post('code-add',file.path,{head,branch,body,sourceSha,line,endLine:end,
          text:file.lines.slice(line-1,end).join('\n'),before:file.lines[line-2],after:file.lines[end]})
        void refresh()
      }})
      for(const note of notes)if(note.branch===branch&&!note.otherBranch)
        for(const reply of note.replies||[])if(!reply.read)
          await post('read',file.path,{head,branch,id:note.id,preview:reply.id})
      if(notes.length)void refresh()
    }catch(error){toast(error.message)}
  }
  async function refresh(){
    clearTimeout(checkAgain)
    if(!enabled||!doc)return
    const id=++version
    try{
      const {notes}=await post('threads',doc.path)
      if(id!==version)return
      code.querySelectorAll('.lc-marker').forEach(el=>el.remove())
      if(notes.some(n=>!quiet(n)))checkAgain=setTimeout(()=>{
        if(!document.hidden)void refresh()
      },60000)
      const groups=new Map()
      for(const note of notes){
        const placed=locate(note,doc.lines)
        const line=placed||Math.min(note.line,doc.lines.length)
        if(!groups.has(line))groups.set(line,[])
        groups.get(line).push({...note,outdated:!placed})
      }
      for(const [line,items] of groups){
        const row=code.querySelector('.line[data-line="'+line+'"] .lineno')
        if(!row)continue
        const button=document.createElement('button')
        button.type='button'
        button.className='lc-marker'
        button.classList.toggle('is-quiet',items.every(quiet))
        button.classList.toggle('is-unread',items.some(n=>!n.otherBranch&&n.replies?.some(r=>!r.read)))
        button.title=items.map(n=>threadLabel(n)+(n.outdated?' · Outdated':'')+' · '+(n.replies?.at(-1)?.body||n.body).slice(0,320)).join('\n')
        button.setAttribute('aria-label','Local discussion on line '+line)
        button.onclick=e=>{e.stopPropagation();void open(doc,line,line,items)}
        row.append(button)
      }
    }catch{/* Reading a snapshot must still work without a local checkout. */}
  }
  return {
    render(file){
      doc=file
      enabled=!getStatus().stats.demo
      version++
      void refresh()
    },
    refresh,
    addMenu(menu,file,line,end){
      if(!enabled||file!==doc)return
      const button=document.createElement('button')
      button.textContent='Ask agent'
      button.onclick=e=>{e.stopPropagation();menu.hidden=true;void open(file,line,end)}
      menu.append(button)
    }
  }
}
