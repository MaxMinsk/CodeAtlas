const count=(n,label,plural=label+'s')=>n.toLocaleString()+' '+(n===1?label:plural)
export const milliseconds=n=>n>=1000?(n/1000).toFixed(2)+' s':n+' ms'
export function indexSummary({cache,reindexedFiles,reusedFiles}){
  const source={hit:'Disk cache hit',memory:'Memory cache hit',clean:'Using HEAD',reused:'Index unchanged',
    saved:'Disk cache miss · saved',disabled:'Cache disabled',unavailable:'Cache unavailable'}[cache]||'Cache miss'
  return {source,files:count(reindexedFiles,'file')+' reindexed · '+reusedFiles.toLocaleString()+' reused'}
}
function panel(modal,dialog,title,content){
  modal(title,'<section class="backend-panel"><div class="backend-head"><button data-action="status">← Backend statistics</button><span role="status">Loading…</span></div>'+content+'</section>')
  dialog.scrollTop=0
  return dialog.querySelector('.backend-panel')
}

export function indexHealth({api,modal,dialog,esc,openFile,sha}){
  const host=panel(modal,dialog,'Index health · '+esc(sha.slice(0,8)),
    '<div class="backend-filters"><input type="search" placeholder="Assembly" aria-label="Assembly filter" maxlength="512">'+
    '<input type="search" placeholder="File or folder" aria-label="File filter"><select aria-label="Reason"><option value="">All reasons</option></select></div>'+
    '<p class="backend-note"></p><div class="backend-rows"></div><footer><button disabled>Previous</button><span></span><button disabled>Next</button></footer>')
  const [assembly,file]=host.querySelectorAll('input'),reason=host.querySelector('select')
  const [prev,next]=host.querySelectorAll('footer button'),rows=host.querySelector('.backend-rows')
  const label=host.querySelector('[role=status]')
  let request,timer
  async function load(offset=0){
    request?.abort()
    request=new AbortController()
    const {signal}=request
    prev.disabled=next.disabled=true
    try{
      const data=await api('index/health',{sha,assembly:assembly.value.trim(),file:file.value.trim(),reason:reason.value,offset},signal)
      if(!host.isConnected||signal.aborted)return
      label.textContent=count(data.errors,'error')+' · '+count(data.assembliesWithErrors,'affected assembly','affected assemblies')+' · '+count(data.skipped,'skipped file')
      const selected=reason.value
      reason.replaceChildren(new Option('All reasons',''))
      for(const [key,count] of Object.entries(data.reasons))reason.add(new Option(key+' ('+count+')',key))
      if(selected&&!Object.hasOwn(data.reasons,selected))reason.add(new Option(selected+' (0)',selected))
      reason.value=selected
      host.querySelector('.backend-note').textContent=!data.semantic?'This snapshot has no semantic index.':
        !data.completeDiagnostics?'Some locations are unavailable. Rebuild without the disk cache to refresh older snapshots.':
        'Index diagnostics can reflect missing references or project settings. Select a location to open its source.'
      rows.innerHTML=data.entries.map((row,i)=>{
        const jump=row.file&&row.line&&!row.skipped
        return '<button class="health-row" '+(jump?'data-location="'+i+'"':'disabled')+'><b>'+esc(row.code)+(row.count>1?' × '+row.count:'')+
          '</b><span><strong>'+esc(row.assembly)+'</strong> · '+esc(row.reason)+
          (row.message?'<small>'+esc(row.message)+'</small>':'')+(row.file?'<code>'+esc(row.file)+(row.line?':'+row.line+':'+row.column:'')+'</code>':'')+'</span></button>'
      }).join('')||'<p>No matching diagnostics.</p>'
      rows.scrollTop=0
      rows.onclick=e=>{
        const button=e.target.closest('[data-location]')
        if(button){dialog.close();void openFile(data.entries[Number(button.dataset.location)])}
      }
      prev.disabled=!offset
      next.disabled=offset+data.limit>=data.matches
      prev.onclick=()=>load(Math.max(0,offset-data.limit))
      next.onclick=()=>load(offset+data.limit)
      host.querySelector('footer span').textContent=data.matches<=data.limit?count(data.matches,'row'):(offset+1)+'–'+(offset+data.entries.length)+' of '+data.matches
    }catch(e){if(!signal.aborted)label.textContent=e.message}
  }
  function filter(){
    request?.abort()
    clearTimeout(timer)
    timer=setTimeout(()=>load(),170)
  }
  assembly.oninput=file.oninput=filter
  reason.onchange=filter
  dialog.addEventListener('close',()=>{clearTimeout(timer);request?.abort()},{once:true})
  void load()
}

export function agentActivity({api,modal,dialog,esc}){
  const host=panel(modal,dialog,'Agent activity','<p class="backend-note">Live graph queries and local review · last 16 requests · overlapping timings</p><div class="backend-rows"></div>')
  const rows=host.querySelector('.backend-rows'),label=host.querySelector('[role=status]')
  const ms=milliseconds
  async function update(){
    if(!host.isConnected||!dialog.open)return
    try{
      const data=await api('agent/activity')
      label.textContent=data.active+' running · '+data.total+' completed · '+data.failed+' failed'
      const output=[...data.running,...data.recent.reverse()].map(item=>{
        const t=item.timings,local=item.local
        const details=t?Object.entries({'Git':t.gitMs,Discovery:t.discoveryMs,'Cache read':t.cacheReadMs,Index:t.indexMs,Graph:t.graphMs,JSON:t.serializationMs,Queue:t.waitMs})
          .filter(([,value])=>value>0).map(([name,value])=>name+' '+ms(value)+(name==='Git'?' ('+count(t.gitCalls,'call')+')':'')):item.stages
        if(local)details.push(count(local.inputs,'input')+' ('+local.sources+' C#)','Cache '+local.cache)
        if(item.impact)details.push(count(item.impact.possible,'possible consumer'),count(item.impact.warnings,'warning'))
        const operation=({'review-prepare':'Prepare local review','review-impact':'Review impact','impact-changes':'impact --changed'})[item.operation]||item.operation
        return '<article class="activity-row"><strong>'+esc(operation)+'</strong><b class="'+(item.outcome&&item.outcome!=='ok'?'warn':'')+'">'+
          esc(item.outcome||'running')+'</b><time>'+(item.at?new Date(item.at).toLocaleTimeString():'Now')+'</time><code>'+ms(t?.elapsedMs??item.elapsedMs)+
          '</code>'+(details.length?'<small>'+esc(details.join(' · '))+'</small>':'')+'</article>'
      }).join('')||'<p>No requests yet. Run Impact in Changes or query this project with the CLI.</p>'
      if(rows.innerHTML!==output)rows.innerHTML=output
    }catch(e){label.textContent=e.message}
    if(host.isConnected&&dialog.open)setTimeout(update,2000)
  }
  void update()
}
