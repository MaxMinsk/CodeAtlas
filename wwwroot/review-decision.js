export function reviewDecision(button,row,data,send,summary){
  if(!button)return
  const self=data.reviewer?.toLowerCase()===data.pull.author.toLowerCase()
  button.disabled=self||!data.canComment||!data.reviewer
  button.title=self?'You cannot review your own pull request':button.disabled?'Sign in with a review account':'Approve or request changes on GitHub'
  button.onclick=()=>{
    const dialog=document.createElement('dialog')
    dialog.className='rv-decision'
    dialog.setAttribute('aria-label','Review pull request')
    dialog.innerHTML='<form><h2>Review pull request</h2><p></p><div class="rv-checklist" role="status"></div>'+
      '<label><input type="radio" name="decision" value="APPROVE" required> Approve</label>'+
      '<label><input type="radio" name="decision" value="REQUEST_CHANGES"> Request changes</label>'+
      '<textarea aria-label="Review summary" placeholder="Leave a summary (optional)" rows="5" maxlength="65536"></textarea>'+
      '<small role="alert"></small><footer><button type="button">Cancel</button><button type="submit" disabled>Submit review</button></footer></form>'
    const form=dialog.querySelector('form'),area=form.querySelector('textarea')
    const cancel=form.querySelector('[type=button]'),submit=form.querySelector('[type=submit]')
    form.querySelector('p').textContent=row.repo+' #'+row.number+' · '+data.headSha.slice(0,8)+' · @'+data.reviewer
    const checklist=form.querySelector('.rv-checklist')
    summary().then(({remaining,drafts,pending})=>{
      for(const [count,label] of [[remaining,'unviewed files'],[drafts,'GitHub drafts'],[pending,'pending questions']]){
        const metric=document.createElement('span')
        const value=document.createElement('strong')
        value.textContent=count??'–'
        metric.classList.toggle('unfinished',count>0)
        metric.append(value,label)
        checklist.append(metric)
      }
    }).catch(()=>{checklist.textContent='Review progress unavailable.'})
    let busy=false
    function update(){
      const decision=form.elements.namedItem('decision').value
      area.required=decision==='REQUEST_CHANGES'
      area.placeholder=area.required?'Describe what needs to change':'Leave a summary (optional)'
      submit.textContent=area.required?'Request changes on GitHub':decision?'Approve on GitHub':'Submit review'
      submit.disabled=busy||!decision||area.required&&!area.value.trim()
    }
    form.oninput=update
    cancel.onclick=()=>dialog.close()
    dialog.onclose=()=>dialog.remove()
    dialog.oncancel=e=>{if(busy)e.preventDefault()}
    dialog.onkeydown=e=>e.stopPropagation()
    form.onsubmit=async e=>{
      e.preventDefault()
      if(busy||submit.disabled)return
      busy=true
      const event=form.elements.namedItem('decision').value
      for(const field of form.elements)field.disabled=true
      submit.textContent='Submitting…'
      const error=form.querySelector('small')
      error.textContent=''
      try{
        const result=await send({event,body:area.value.trim(),head:data.headSha,reviewer:data.reviewer,accountId:data.accountId})
        button.textContent=result.state==='APPROVED'?'Approved':'Changes requested'
        dialog.close()
      }catch(err){
        error.textContent=err.message
        busy=false
        for(const field of form.elements)field.disabled=false
        update()
      }
    }
    document.body.append(dialog)
    dialog.showModal()
  }
}
