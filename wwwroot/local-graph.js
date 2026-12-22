import {symbolActions} from './review-navigation.js'
import {renderDiff} from './diff.js'

// One preparation request for all mounted diffs. Numeric IDs never cross revisions.
export function localGraph({root,post,esc,icon,jump}){
  let scope,prepared,abort=new AbortController(),view
  const button=root.querySelector('[data-impact]')
  const progress=root.querySelector('.lc-index')
  function reset(){
    progress.hidden=true
    abort.abort()
    abort=new AbortController()
    scope=prepared=null
    button.disabled=true
  }
  function sync(state,mode,target){
    const id=JSON.stringify([state.head,state.basis,mode,target,state.files.map(f=>[f.path,f.version])])
    if(id!==scope){
      reset()
      scope=id
      view=mode
      button.disabled=!state.files.some(f=>/\.cs$/i.test(f.path))
    }
  }
  function prepare(){
    return prepared??=prepareWithProgress(abort.signal)
  }
  async function prepareWithProgress(signal){
    const progressId=crypto.randomUUID().replaceAll('-','')
    const started=performance.now()
    const bar=progress.querySelector('progress'),label=progress.querySelector('span'),time=progress.querySelector('time')
    let finished=false,timer
    function show({phase='Indexing local edits',stage,done,total,percent}){
      const duration=Math.floor((performance.now()-started)/1000)
      time.textContent=Math.floor(duration/60)+'m '+duration%60+'s'
      const counts=total>0?done.toLocaleString()+' / '+total.toLocaleString()+' files':''
      if(Number.isFinite(percent))bar.value=percent
      else bar.removeAttribute('value')
      label.textContent=[phase,stage,counts,Number.isFinite(percent)?percent+'%':''].filter(Boolean).join(' · ')
      const impact=root.querySelector('.lc-analysis .lc-results[data-preparing]')
      if(impact)impact.textContent=label.textContent+' · '+time.textContent
      progress.hidden=false
    }
    async function tick(){
      if(finished||signal.aborted)return
      const data=await post('progress',{progressId},signal).catch(()=>({}))
      if(finished||signal.aborted)return
      show(data)
      timer=setTimeout(tick,1000)
    }
    timer=setTimeout(tick,450)
    try{return await post('prepare',{progressId},signal)}
    catch(error){
      if(!signal.aborted)prepared=null
      throw error
    }finally{
      finished=true
      clearTimeout(timer)
      if(!signal.aborted)progress.hidden=true
    }
  }
  function navigation(path,host,previous=false,source=null){
    const signal=abort.signal
    const current=()=>!signal.aborted&&host.isConnected&&root.open
    let snapshot
    const activate=symbolActions({path,current,esc,icon,sha:previous?'Base':view==='staged'?'Index':'Local',
      snippet:hit=>esc(hit.text.trim()),resolve:id=>post('symbol',{id,snapshot,previous},signal),
      jump:hit=>follow({...hit,revision:previous?'base':'current'},snapshot,signal)})
    return {activate,async load(report){
      report('Indexing local edits…')
      snapshot=(await prepare()).snapshot
      return source??post('file',{path,snapshot,previous},signal)
    }}
  }
  function modal(label){
    const panel=document.createElement('dialog')
    panel.className='lc-analysis'
    panel.setAttribute('aria-label',label)
    panel.innerHTML='<div class="lc-analysis-bar"><strong>'+esc(label)+'</strong><span class="spacer"></span>'+
      '<button aria-label="Close" title="Close (Esc)">'+icon('x')+'</button></div><div class="lc-results" role="status">Preparing local index…</div>'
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
  button.onclick=async()=>{
    const signal=abort.signal
    const panel=modal('Review impact')
    const host=panel.querySelector('.lc-results')
    const labels={symbols:'Changed symbols',tests:'Affected tests',callers:'Callers',possibleConsumers:'Possible via interface',assemblies:'Assemblies',files:'Files',warnings:'Warnings'}
    try{
      host.dataset.preparing='true'
      const {snapshot}=await prepare()
      delete host.dataset.preparing
      if(signal.aborted||!panel.open)return
      host.textContent='Finding callers and tests…'
      const first=await post('impact',{snapshot},signal)
      if(signal.aborted||!panel.open)return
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
              }catch(error){more.textContent=error.message}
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
      if(!signal.aborted){prepared=null;host.textContent=error.message+' Refresh Changes to retry.'}
    }
  }
  return {navigation,sync,reset}
}
