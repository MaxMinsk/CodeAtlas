import {symbolActions} from './review-navigation.js'
import {renderDiff} from './diff.js'
import {indexSummary,milliseconds} from './backend-panels.js'

// One preparation request for all mounted diffs. Numeric IDs never cross revisions.
export function localGraph({root,post,esc,icon,jump}){
  let scope,prepared,snapshot,impact,pending,prepareError,abort=new AbortController(),view
  const waiting=new WeakMap()
  const button=root.querySelector('[data-impact]')
  const progress=root.querySelector('.lc-index')
  const status=root.querySelector('.lc-impact-status')
  const summary=root.querySelector('[data-index-summary]')
  const details=root.querySelector('#lc-index-details')
  const hint=button.title
  function clearSummary(){
    details.hidePopover?.()
    summary.hidden=true
    details.replaceChildren()
  }
  function showSummary({fileWork,headWork,timings}){
    if(!fileWork||!timings)return
    function section(label,work){
      const {files,source}=indexSummary(work)
      return '<div><b>'+label+'</b><span>'+esc(source)+'</span></div><p>'+esc(files)+
        (work.skipped?' · '+work.skipped.toLocaleString()+' skipped':'')+'</p>'
    }
    const {elapsedMs,discoveryMs,indexMs,analysisMs,cacheReadMs,waitMs}=timings
    const stages=[['Read local edits',discoveryMs],['Index',indexMs],['Index · Cache read',cacheReadMs],['Index · Analysis',analysisMs],['Waiting',waitMs]]
    details.innerHTML='<div><b>Indexing summary</b><time>'+milliseconds(elapsedMs)+'</time></div>'+
      section(view==='staged'?'Staged edits':'Working tree',fileWork)+(headWork?section('HEAD',headWork):'')+
      '<dl>'+stages.filter(([,ms],i)=>i<2||ms>0).map(([name,ms])=>'<dt>'+name+'</dt><dd>'+milliseconds(ms)+'</dd>').join('')+'</dl>'
    summary.hidden=false
  }
  function describe(){
    const label=button.querySelector('span').textContent
    const details=[status.textContent,progress.hidden?'':progress.title].filter(Boolean).join(' · ')
    button.setAttribute('aria-label',details?label+' · '+details:label)
    button.title=details||hint
  }
  function action(label,message=''){
    button.querySelector('span').textContent=label
    if(progress.hidden)button.querySelector('small').textContent=''
    if(pending)button.setAttribute('aria-disabled','true')
    else button.removeAttribute('aria-disabled')
    button.toggleAttribute('data-ready',!!impact)
    status.textContent=message
    describe()
  }
  function reset(){
    abort.abort()
    abort=new AbortController()
    scope=prepared=snapshot=impact=prepareError=null
    pending=false
    progress.hidden=true
    clearSummary()
    action('Impact')
    button.disabled=true
    for(const panel of root.querySelectorAll('.lc-analysis[open]'))panel.close()
  }
  function sync(state,mode,target){
    const id=JSON.stringify([state.branch,state.head,state.basis,mode,target,state.stamp])
    if(id!==scope){
      reset()
      scope=id
      view=mode
      button.disabled=!state.files.some(f=>/\.cs$/i.test(f.path))
    }
  }
  function prepare(retry=false){
    // Virtualized files mount independently. A failed index waits for an
    // explicit retry instead of starting a new build for every visible file.
    if(prepareError&&!retry)throw prepareError
    prepareError=null
    return prepared??=prepareWithProgress(abort.signal)
  }
  function failed(error){
    prepared=snapshot=impact=null
    pending=false
    clearSummary()
    action('Retry Impact','Analysis failed. '+error.message)
  }
  async function prepareWithProgress(signal){
    clearSummary()
    const progressId=crypto.randomUUID().replaceAll('-','')
    const started=performance.now()
    const bar=progress.querySelector('progress'),time=progress.querySelector('time')
    let finished=false,timer
    function show({phase='Indexing local edits',stage,done,total,percent}){
      const duration=Math.floor((performance.now()-started)/1000)
      time.textContent=Math.floor(duration/60)+'m '+duration%60+'s'
      const counts=total>0&&Number.isFinite(done)?done.toLocaleString()+'/'+total.toLocaleString()+' files':''
      const overall=Number.isFinite(percent)?percent+'%':''
      if(overall)bar.value=percent
      else bar.removeAttribute('value')
      const totalLabel=overall?overall+' overall':''
      const stageLabel=[stage||phase,counts].filter(Boolean).join(' ')
      progress.querySelector('.lc-overall').textContent=totalLabel
      progress.querySelector('.lc-stage').textContent=stageLabel
      progress.title=[stage&&phase,totalLabel,stageLabel,time.textContent].filter(Boolean).join(' · ')
      button.querySelector('small').textContent=overall||'…'
      progress.hidden=false
      describe()
    }
    async function tick(){
      if(finished||signal.aborted)return
      const data=await post('progress',{progressId},signal).catch(()=>({}))
      if(finished||signal.aborted)return
      show(data)
      timer=setTimeout(tick,1000)
    }
    timer=setTimeout(tick,450)
    try{
      const ready=await post('prepare',{progressId},signal)
      signal.throwIfAborted()
      snapshot=ready.snapshot
      progress.hidden=true
      showSummary(ready)
      if(!pending)action('Impact')
      for(const host of root.querySelectorAll('.rd-host')){
        const reload=waiting.get(host)
        waiting.delete(host)
        if(reload)void reload()
      }
      return snapshot
    }catch(error){
      if(!signal.aborted){
        progress.hidden=true
        prepareError=error
        failed(error)
      }
      throw error
    }finally{
      finished=true
      clearTimeout(timer)
    }
  }
  function navigation(path,host,previous=false,source=null){
    const signal=abort.signal
    const current=()=>!signal.aborted&&host.isConnected&&root.open
    let snapshot,retry=false
    const activate=symbolActions({path,current,esc,icon,sha:previous?'Base':view==='staged'?'Index':'Local',
      snippet:hit=>esc(hit.text.trim()),resolve:id=>post('symbol',{id,snapshot,previous},signal),
      jump:hit=>follow({...hit,revision:previous?'base':'current'},snapshot,signal)})
    return {activate,
      onUnavailable(reload){
        if(!signal.aborted&&prepareError){
          retry=true
          waiting.set(host,reload)
        }
      },
      async load(report){
        report('Indexing local edits…')
        signal.throwIfAborted()
        waiting.delete(host)
        snapshot=await prepare(retry)
        return source??post('file',{path,snapshot,previous},signal)
      }}
  }
  function modal(label){
    const panel=document.createElement('dialog')
    panel.className='lc-analysis'
    panel.setAttribute('aria-label',label)
    panel.innerHTML='<div class="lc-analysis-bar"><strong>'+esc(label)+'</strong><span class="spacer"></span>'+
      '<button aria-label="Close" title="Close (Esc)">'+icon('x')+'</button></div><div class="lc-results" role="status">Loading source…</div>'
    panel.querySelector('button').onclick=()=>panel.close()
    panel.onclose=()=>panel.remove()
    panel.onkeydown=e=>e.stopPropagation()
    panel.oncancel=e=>e.stopPropagation()
    root.append(panel)
    panel.showModal()
    return panel
  }
  async function follow(hit,snapshot,signal){
    if(signal.aborted)return
    const previous=hit.revision==='base'
    if(!previous&&jump(hit))return
    // An unchanged dependency or removed API has no row in the current diff.
    const panel=modal((previous?'Comparison base':view==='staged'?'Staged source':'Local source')+' · '+hit.file+':'+hit.line)
    const host=panel.querySelector('.lc-results')
    try{
      const source=await post('file',{snapshot,path:hit.file,previous},signal)
      if(!panel.open||signal.aborted)return
      const first=Math.max(1,hit.line-150)
      const lines=source.lines.slice(first-1,hit.line+150)
      const range=first+','+lines.length
      const patch='@@ -'+range+' +'+range+' @@\n'+lines.map(s=>' '+s).join('\n')
      host.className='lc-source'
      renderDiff(host,{file:{path:hit.file,patch},focusLine:hit.line,focusSide:'RIGHT',viewMode:{state:{wrap:true,split:false},save(){}},
        navigation:navigation(hit.file,host,previous,source)})
    }catch(error){host.textContent=error.message}
  }
  button.onmousedown=event=>{
    if((pending||!snapshot)&&event.button===0&&document.activeElement?.matches('.rd-input'))event.preventDefault()
  }
  button.onclick=async()=>{
    if(pending)return
    const signal=abort.signal
    if(impact)return openReport(impact,snapshot,signal)
    // An early request runs in the background. Even with a warm index, don't
    // interrupt someone who moved on to a comment while the report was loading.
    const openNow=!!snapshot
    pending=true
    if(!openNow)action('Impact requested','The report will be available here. Keep reviewing.')
    try{
      const token=await prepare(true)
      if(signal.aborted)return
      action('Impact requested','Finding callers and tests…')
      const first=await post('impact',{snapshot:token},signal)
      if(signal.aborted)return
      pending=false
      impact=first
      action('Open Impact','Report ready')
      if(openNow&&document.activeElement===button)openReport(first,token,signal)
    }catch(error){
      if(!signal.aborted&&pending)failed(error)
    }
  }
  function openReport(first,snapshot,signal){
    const panel=modal('Review impact')
    const host=panel.querySelector('.lc-results')
    const labels={symbols:'Changed symbols',tests:'Affected tests',callers:'Callers',possibleConsumers:'Possible via interface',assemblies:'Assemblies',files:'Files',warnings:'Warnings'}
    try{
      const s=first.summary
      const pages=new Map([[0,first]])
      const count=(n,label)=>n+' '+label+(n===1?'':'s')
      const cautions=[s.errors||s.baseErrors?count(s.errors,'compiler error')+' ('+s.baseErrors+' at base)':'',
        s.skipped?s.skipped+' skipped':'',s.warnings?count(s.warnings,'warning'):''].filter(Boolean)
      host.innerHTML='<div class="lc-stats">'+[['Changed methods',s.methods],['Affected files',s.files],['Assemblies',s.assemblies],['Suggested tests',s.tests]]
        .map(([label,n])=>'<div><strong>'+n+'</strong>'+label+'</div>').join('')+'</div>'+
        '<p>Static references · up to '+first.depth+' calls · CodeAtlas does not run tests.</p>'+
        (cautions.length?'<p class="lc-caution">Coverage may be incomplete · '+cautions.join(' · ')+'</p>':'')+
        '<div class="lc-tabs"></div><div class="lc-hits"></div>'
      const tabs=host.querySelector('.lc-tabs'),hits=host.querySelector('.lc-hits')
      function select(key){
        for(const tab of tabs.children)tab.setAttribute('aria-pressed',String(tab.dataset.group===key))
        hits.replaceChildren()
        hits.scrollTop=0
        function append(page){
          const {items,nextOffset}=page[key]
          for(const item of items){
            const location=typeof item==='object'
            const row=document.createElement(location?'button':'div')
            if(location){
              const previous=item.revision==='base'
              row.innerHTML='<span class="clip">'+esc(item.signature)+'</span><small class="clip">'+
                esc(item.file+':'+item.line+(item.contract?' · possibly via '+item.contract:''))+'</small><b>'+esc((previous?'Base · ':'')+(item.contract?'possible':item.change||(!item.depth?'changed':item.depth===1?'direct':item.depth+' hops')))+'</b>'
              row.title=item.file+':'+item.line+(item.contract?' · possibly via '+item.contract:'')
              row.onclick=()=>{
                panel.close()
                void follow(item,snapshot,signal)
              }
            }else row.textContent=item
            hits.append(row)
          }
          if(!items.length)hits.textContent='No matches in the indexed graph.'
          if(nextOffset!=null){
            const more=document.createElement('button')
            more.textContent='Show more'
            more.onclick=async()=>{
              more.disabled=true
              try{
                if(!pages.has(nextOffset))pages.set(nextOffset,await post('impact',{snapshot,offset:nextOffset},signal))
                if(!more.isConnected)return
                more.remove()
                append(pages.get(nextOffset))
              }catch(error){
                if(signal.aborted)return
                more.textContent='Retry · '+error.message
                more.disabled=false
              }
            }
            hits.append(more)
          }
        }
        append(first)
      }
      for(const [key,label] of Object.entries(labels)){
        if((key==='warnings'||key==='possibleConsumers')&&!s[key])continue
        const tab=document.createElement('button')
        tab.textContent=label+' · '+s[key]
        tab.dataset.group=key
        tab.onclick=()=>select(key)
        tabs.append(tab)
      }
      select(s.symbols?'symbols':s.warnings?'warnings':'tests')
    }catch(error){
      panel.close()
      failed(error)
    }
  }
  return {navigation,sync,reset}
}
