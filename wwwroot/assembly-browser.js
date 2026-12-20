import {assemblyCanvas} from './assembly-canvas.js'
import {assemblyMap} from './assembly-map.js'
import {colors,inColor,outColor} from './assembly-renderer.js'

const markup=`<div class="stage">
  <section class="sky" aria-label="Assembly graph">
   <canvas class="universe" aria-hidden="true"></canvas>
   <canvas class="network" aria-label="Assembly dependencies. Larger nodes have more lines of C#." role="img"></canvas>
   <div class="searchbox"><label><b data-icon="search"></b><input type="search" autocomplete="off" placeholder="Find assembly" aria-label="Find assembly"><kbd>/</kbd></label><div class="results" hidden></div></div>
   <div class="modes"><button data-mode="all" aria-pressed="true">All</button><button data-mode="groups" title="Group assemblies by feature. Zoom in or double-click to expand.">Constellations</button><button data-mode="focus" aria-pressed="false" title="Selected assembly and its direct connections">Neighbors</button></div>
   <div class="category" aria-label="Assembly types"></div>
   <div class="tools"><button data-op="minus" aria-label="Zoom out"><b data-icon="minus"></b></button><output>100%</output><button data-op="plus" aria-label="Zoom in"><b data-icon="plus"></b></button><button data-op="fit" aria-label="Fit graph" title="Fit graph"><b data-icon="fit"></b></button></div>
   <div class="waiting">Placing assemblies…</div><div class="hint" hidden></div>
  </section>
  <div class="inspector" aria-label="Selected assembly"><div class="selection" aria-live="polite"></div><div class="links"></div></div>
 </div>
 <div class="ag-foot"><span class="counts"></span><span class="scale"><b data-icon="sizes"></b>Size by lines of code</span><button class="notice" data-op="warnings" hidden></button><span class="version"></span></div>`
const paths={
 search:'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm-2 5 6 6',fit:'M3 9V4h5m8 0h5v5m0 6v5h-5m-8 0H3v-5',plus:'M4 12h16M12 4v16',minus:'M4 12h16',sizes:'M6 16a2 2 0 1 1-4 0 2 2 0 1 1 4 0M22 12a6 6 0 1 1-12 0 6 6 0 1 1 12 0',
 out:'M4 18 18 4M7 4h11v11',into:'M19 5 5 19M16 19H5V8',right:'m9 5 7 7-7 7'
}
const glyph=id=>'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="'+paths[id]+'"/></svg>'
const types=['Runtime','Editor','Tests']
const fmt=n=>n.toLocaleString('en-US')
const count=(n,label,plural=label+'s')=>fmt(n)+' '+(n===1?label:plural)
const esc=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
const dot=i=>'<i class="dot" style="--col:'+colors[i]+'"></i>'

export function assemblyBrowser({icon,openFile,onClose,onSelect}){
  let session,cache
  function close(){
    if(!session)return
    session.controller.abort()
    session.dispose?.()
    session.host.replaceChildren()
    session=null
  }
  async function open({host,sha,name,assembly,context,preferences,reveal}){
    close()
    const controller=new AbortController(),{signal}=controller
    session={host,controller}
    host.innerHTML='<div class="assembly-empty" role="status">Loading assembly graph…</div>'
    if(cache?.sha!==sha){
      const response=await fetch('/api/assemblies?'+new URLSearchParams({sha}),{signal})
      if(!response.ok)throw Error(response.status===409?'Snapshot changed. Reopen Assemblies.':'Could not load assembly dependencies.')
      const data=await response.json()
      if(signal.aborted)return
      cache={sha,map:assemblyMap(data.assemblies),warnings:data.warnings||[]}
    }
    if(context&&![...context.changed.keys()].some(key=>cache.map.byName.has(key)))
      throw Error('No active assemblies own the changed files at '+sha.slice(0,8)+'.')
    if(!cache.map.units.length){
      host.innerHTML='<div class="assembly-empty">No active assemblies in this snapshot.'+
        warningsMarkup(cache.warnings)+'<button>Back to Code</button></div>'
      host.querySelector('button').onclick=onClose
      return
    }
    const root=document.createElement('div')
    root.id='atlas-space'
    root.innerHTML=markup
    host.replaceChildren(root)
    session.dispose=mount(root,cache,{assembly,name,icon,onClose,onSelect,openFile,signal,context,preferences,reveal})
  }
  return {open,close,active:()=>!!session}
}

function warningsMarkup(warnings){
  return warnings.length?'<details class="notice"><summary>Assembly warnings · '+fmt(warnings.length)+'</summary>'+
    warnings.map(w=>'<div>'+esc(w)+'</div>').join('')+'</details>':''
}

function mount(root,{sha,map,warnings},{assembly,name,icon,onClose,onSelect,openFile,signal,context,preferences,reveal}){
  const $=s=>root.querySelector(s),all=s=>[...root.querySelectorAll(s)]
  for(const el of all('[data-icon]'))el.innerHTML=glyph(el.dataset.icon)
  const input=$('input'),results=$('.results'),links=$('.links'),selection=$('.selection')
  $('.version').textContent=sha.slice(0,8)
  $('.version').title=name+' · '+sha
  const changed=context?[...context.changed.keys()].map(key=>map.byName.get(key)).filter(Boolean):[]
  if(context){
    const options=changed.map(n=>'<option value="'+n.i+'">'+esc(n.name)+' · '+context.changed.get(n.name)+'</option>').join('')
    root.insertAdjacentHTML('afterbegin','<div class="ag-changes">'+
      '<button data-op="close">'+icon('arrow-left')+'Back to diff</button><strong>'+esc(context.label)+' · '+sha.slice(0,8)+'</strong>'+
      '<span>'+changed.length+' changed '+(changed.length===1?'assembly':'assemblies')+
      (context.partial||changed.length<context.changed.size?' (partial)':'')+'</span>'+
      '<select aria-label="Changed assemblies" title="Assembly and number of changed files">'+
      '<option value="" disabled>Jump to change…</option>'+options+'</select></div>')
    $('.ag-changes select').onchange=e=>select(+e.target.value,true)
  }
  const prefixes=preferences.prefixes
  const matching=new Set(map.units.filter(n=>prefixes.some(p=>n.name.startsWith(p))).map(n=>n.i))
  const excluded=preferences.ignore&&prefixes.length?matching:null
  const filterLabel=prefixes.includes('Common.')?'Ignore Common':'Ignore prefixes'
  const extra=filterLabel==='Ignore Common'&&prefixes.length>1?' +'+(prefixes.length-1):''
  const filterTitle=(prefixes.join(', ')||'No prefixes')+' · '+fmt(matching.size)+' matching assemblies · Edit in Project settings → Assemblies'
  const initial=map.byName.get(assembly)||changed[0]||map.units.find(n=>n.path&&n.path===assembly)
  const candidates=map.units.filter(n=>!excluded?.has(n.i))
  const degree=node=>node.refs.length+node.used.length
  const revealed=reveal&&excluded?.has(initial?.i)?initial.i:-1
  const entry=initial&&(!excluded?.has(initial.i)||revealed>=0)?initial:
    candidates.reduce((a,b)=>!a||degree(a)<degree(b)?b:a,null)
  const state={clustered:map.units.length>=40&&map.groups.length>0,hidden:new Set(),expanded:new Set(),
    selected:entry?.i,focus:false,excluded,revealed}
  const allowed=id=>!state.excluded?.has(id)||id===state.revealed
  const visible=id=>allowed(id)&&!state.hidden.has(map.units[id].type)
  if(initial?.group!=null&&state.clustered&&allowed(initial.i)&&revealed<0)state.expanded.add(initial.group)
  const clusterToggle=$('[data-mode=groups]')
  clusterToggle.disabled=!map.groups.length
  if(clusterToggle.disabled)clusterToggle.title='No assemblies share a feature in this snapshot.'
  const warningButton=$('[data-op=warnings]')
  warningButton.hidden=!warnings.length
  warningButton.textContent=warnings.length+' warnings'
  let graph
  const canvas=assemblyCanvas($('.sky'),{
    select,expand,collapse,drill:()=>state.expanded.size>0,
    point(id){
      links.querySelector('.lit')?.classList.remove('lit')
      if(id>=0)links.querySelector('[data-node="'+id+'"]')?.classList.add('lit')
    }
  })
  function row(n,badge=''){
    return '<button data-node="'+n.i+'">'+dot(n.type)+'<span>'+esc(n.name)+'</span>'+badge+'<b data-icon="right">'+glyph('right')+'</b></button>'
  }
  function group(label,ids,dir,color){
    const entries=[...ids].map(([id,count])=>[map.all[id],count]).sort(([a],[b])=>a.name.localeCompare(b.name))
    return '<div class="ag-list"><h3><b data-icon="'+dir+'" style="color:'+color+'">'+glyph(dir)+'</b>'+label+'<span>'+fmt(ids.size)+'</span></h3>'+
      (entries.length?entries.map(([n,c])=>row(n,c>1?'<em title="Direct references">×'+c+'</em>':'')).join(''):'<div class="none">None in view</div>')+'</div>'
  }
  function details(){
    const n=graph.current,cluster=n.members!=null
    if(context)$('.ag-changes select').value=context.changed.has(n.name)&&!cluster?n.i:''
    const expandButton=cluster?'<button data-op="expand">'+icon('maximize-2')+'Expand constellation</button>':''
    const back=state.expanded.size?'<button data-op="collapse">'+icon('arrow-left')+'All constellations</button>':''
    const source=n.path?'<button data-op="open" title="'+esc(n.path)+'">'+icon('braces')+'Open .asmdef</button>':''
    selection.innerHTML='<div class="seltype">'+dot(n.type)+(cluster?'Constellation':types[n.type]+' assembly')+
      '<button data-op="close" title="Back to '+(context?'diff':'Code')+' (Esc)" aria-label="Back to '+(context?'diff':'Code')+'">'+icon('x')+'</button></div>'+
      '<h2>'+esc(n.name)+'</h2><div class="summary">'+count(n.lines,'line')+'<i>·</i>'+count(n.files,'C# file')+'</div>'+
      (cluster?'<div class="path">'+n.children.length+' assemblies · '+n.internal+' internal references</div>':
        '<div class="path">'+esc(n.path||'Predefined assembly')+'</div>')+
      '<div class="actions">'+back+expandButton+source+'</div>'
    const unresolved=new Set(n.children.flatMap(id=>map.units[id].unresolvedExternal||[]))
    const external=[...new Set(n.children.flatMap(id=>map.units[id].external||[]))].sort()
    const ext=external.length?'<details><summary>External · '+external.length+(unresolved.size?' · '+unresolved.size+' unresolved':'')+'</summary>'+
      external.map(x=>'<div class="'+(unresolved.has(x)?'notice':'')+'">'+esc(x)+(unresolved.has(x)?' (unresolved)':'')+'</div>').join('')+'</details>':''
    const members=cluster?'<div class="ag-list"><h3>'+icon('boxes')+'Assemblies<span>'+n.children.length+'</span></h3>'+
      n.children.map(id=>row(map.units[id])).join('')+'</div>':''
    links.innerHTML=members+group('Depends on',n.refs,'out',outColor)+group('Used by',n.used,'into',inColor)+ext+warningsMarkup(warnings)
    links.scrollTop=0
    onSelect?.(cluster?'':n.name)
  }
  function render(){
    graph=map.project(state)
    if(!graph.current){state.hidden.clear();state.expanded.clear();graph=map.project(state)}
    if(context)for(const n of graph.nodes.values())n.changed=n.children.some(id=>context.changed.has(map.units[id].name))
    state.selected=graph.current?.i
    for(const el of all('[data-mode]')){
      const mode=el.dataset.mode
      if(mode==='focus')el.disabled=!graph.current
      el.setAttribute('aria-pressed',String(mode==='focus'?state.focus:mode==='groups'?state.clustered:!state.clustered&&!state.focus))
    }
    $('.category').innerHTML=types.map((t,i)=>'<button data-type="'+i+'" aria-pressed="'+!state.hidden.has(i)+'" title="Show or hide '+t+'">'+dot(i)+t+'</button>').join('')+
      '<button data-op="common" aria-label="'+filterLabel+'" aria-pressed="'+!!state.excluded+'" title="'+esc(filterTitle)+'"'+
      (prefixes.length?'':' disabled')+'>'+filterLabel+extra+'</button>'
    $('.counts').textContent=count(graph.visible,'assembly','assemblies')+' · '+count(graph.references,'reference')+
      (state.clustered?' · '+count([...graph.nodes.values()].filter(n=>n.members).length,'constellation'):'')
    if(graph.current)details()
    else{
      selection.innerHTML='<h2>No visible assemblies</h2><div class="path">Turn off the prefix filter or search for an assembly.</div>'
      links.innerHTML=warningsMarkup(warnings)
      onSelect?.('')
    }
    canvas.run(graph)
  }
  function dismiss(){results.hidden=true;input.value='';input.blur()}
  function select(i,center=false){
    dismiss()
    const node=map.all[i]
    if(!node.members&&state.excluded?.has(i)&&state.revealed!==i){
      state.revealed=i
      state.hidden.delete(node.type)
      state.expanded.clear()
      state.selected=i
      render()
      if(center)canvas.center(graph.current)
      return
    }
    if(node.members)state.clustered=true
    // From a collapsed group, a member click reveals that feature. From a
    // detail view, a sibling group opens in the overall dependency map.
    if(state.focus||!graph.nodes.has(i)){
      if(!node.members)state.hidden.delete(node.type)
      else for(const child of node.members)state.hidden.delete(map.units[child].type)
      if(state.clustered&&!state.expanded.has(node.group)){
        state.expanded.clear()
        if(node.group!=null)state.expanded.add(node.group)
      }
      state.selected=i
      render()
    }else{
      state.selected=i
      graph.current=graph.nodes.get(i)
      details();canvas.pointAt(-1)
      if(center)canvas.center(graph.current)
    }
  }
  function expand(i){
    const node=map.all[i]
    if(!node.members){
      state.focus=!state.focus
      state.selected=i
    }else{
      state.clustered=true
      state.expanded=new Set([i])
      state.focus=false
      state.selected=node.members.filter(visible)
        .sort((a,b)=>map.units[b].lines-map.units[a].lines)[0]
    }
    render()
  }
  function collapse(){
    state.selected=state.expanded.values().next().value
    state.expanded.clear();state.focus=false;render()
  }
  function find(){
    const value=input.value.trim().toLowerCase()
    const rank=n=>n.name.toLowerCase()===value?0:n.name.toLowerCase().endsWith('.'+value)?1:2
    const found=map.all.filter(n=>n.name.toLowerCase().includes(value)&&
      (!n.members||n.members.some(id=>!state.excluded?.has(id))))
      .sort((a,b)=>rank(a)-rank(b)||Number(!!a.members)-Number(!!b.members)||(b.lines||0)-(a.lines||0))
    results.innerHTML=found.length?found.map(n=>row(n,n.members?'<small>Group</small>':!allowed(n.i)?'<small>Hidden</small>':'')).join(''):'<div class="none">No matching assemblies</div>'
    results.hidden=false;results.scrollTop=0
  }
  root.onclick=e=>{
    const button=e.target.closest('button')
    if(!button)return
    const {mode,op,node,type}=button.dataset
    if(node!=null)return select(+node,true)
    if(op==='close')return onClose()
    if(op==='common'){
      state.excluded=state.excluded?null:matching
      state.revealed=-1
      preferences.setIgnore(!!state.excluded)
      if(state.expanded.size&&!map.all[[...state.expanded][0]].members.some(visible))state.expanded.clear()
      return render()
    }
    if(op==='open')return openFile(graph.current.path)
    if(op==='expand')return expand(graph.current.i)
    if(op==='collapse')return collapse()
    if(op==='plus'||op==='minus')return canvas.zoom(op==='plus'?1.3:1/1.3)
    if(op==='warnings'){
      const list=links.querySelector('details.notice')
      if(list){list.open=true;list.scrollIntoView({block:'nearest'})}
      return
    }
    if(mode==='focus')state.focus=!state.focus
    if(mode==='all'||mode==='groups'){
      if(mode==='all'&&graph.current?.members)state.selected=graph.current.children[0]
      state.clustered=mode==='groups'
      state.focus=false
      state.expanded.clear()
    }
    if(type!=null){
      const i=Number(type)
      if(!state.hidden.delete(i)){
        if(!map.units.some(n=>n.type!==i&&visible(n.i)))return
        state.hidden.add(i)
        if(state.expanded.size){
          const g=map.all[[...state.expanded][0]]
          const remaining=g.members.filter(visible)
          if(!remaining.length)state.expanded.clear()
          else if(graph.current?.type===i)state.selected=remaining[0]
        }
      }
    }
    render()
  }
  links.onpointerover=e=>{
    const button=e.target.closest('[data-node]')
    if(button)canvas.pointAt(graph.owner.get(+button.dataset.node)??+button.dataset.node)
  }
  links.onpointerout=e=>{if(e.target.closest('[data-node]'))canvas.pointAt(-1)}
  input.oninput=find;input.onfocus=find;input.onclick=find
  root.onpointerdown=e=>{if(!$('.searchbox').contains(e.target))results.hidden=true}
  root.closest('dialog').addEventListener('keydown',e=>{
    if(e.altKey||e.metaKey||e.ctrlKey)return
    if(e.key==='Escape'&&(!results.hidden||e.target===input)){e.preventDefault();dismiss();return}
    if(e.key==='/'&&e.target!==input){e.preventDefault();input.focus();return}
    if(!e.target.closest('.searchbox'))return
    if(e.key==='Enter'&&e.target===input){e.preventDefault();results.querySelector('button')?.click()}
    if(e.key==='ArrowDown'||e.key==='ArrowUp'){
      e.preventDefault()
      const items=[input,...all('.results button')]
      items[(items.indexOf(e.target)+(e.key==='ArrowDown'?1:items.length-1))%items.length].focus()
    }
  },{signal})
  render()
  return canvas.dispose
}
