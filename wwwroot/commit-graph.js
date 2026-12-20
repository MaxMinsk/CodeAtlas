// Each occupied lane is waiting for one exact parent. Rebuild across page
// boundaries so an unseen parent continues through every intervening row.
export function commitLanes(rows){
  const lanes=[]
  let width=1
  function vacant(){
    const slot=lanes.indexOf(null)
    return slot<0?lanes.length:slot
  }
  const tracks=rows.map(row=>{
    const incoming=lanes.indexOf(row.fullSha)
    const lane=incoming<0?vacant():incoming
    const segments=[]
    for(const [i,target] of lanes.entries()){
      if(target&&i!==lane)segments.push([i,i,true])
    }
    lanes[lane]=null
    for(const [p,parent] of row.parents.entries()){
      let end=lanes.indexOf(parent)
      if(end<0){
        end=p===0?lane:vacant()
        lanes[end]=parent
      }
      segments.push([lane,end,false])
    }
    width=Math.max(width,lanes.length)
    return {lane,incoming:incoming>=0,segments}
  })
  return {tracks,width}
}

const colors=['#82b5ff','#58d5ae','#d49afb','#f4bb68','#ee899e','#71d1ec','#c0d878']
export function commitGraph(rows){
  if(!rows.length||rows.some(row=>!row.fullSha||!Array.isArray(row.parents)))return null
  const {tracks,width}=commitLanes(rows)
  const gap=width<=5?12:width<=9?10:8
  const x=i=>8+i*gap
  const size=x(width-1)+8
  return tracks.map(({lane,incoming,segments},index)=>{
    const row=rows[index]
    const paths=segments.map(([start,end,pass])=>{
      const d=pass?'M'+x(start)+' 0V100':'M'+x(start)+' 50C'+x(start)+' 78 '+x(end)+' 64 '+x(end)+' 100'
      return '<path d="'+d+'" stroke="'+colors[end%colors.length]+'"/>'
    })
    const color=colors[lane%colors.length]
    if(incoming)paths.push('<path d="M'+x(lane)+' 0V50" stroke="'+color+'"/>')
    const kind=row.boundary?'boundary':row.parents.length>1?'merge':!row.parents.length?'root':'commit'
    return '<span aria-hidden="true" class="cl-rail" style="width:'+size+'px">'+
      '<svg viewBox="0 0 '+size+' 100" preserveAspectRatio="none">'+paths.join('')+'</svg>'+
      '<i class="cl-'+kind+'" style="left:'+x(lane)+'px;color:'+color+'"></i></span>'
  })
}

export function captureLog(list){
  const top=list.getBoundingClientRect().top
  const visible=[]
  for(const item of list.querySelectorAll('[data-commit-id]')){
    const rect=item.getBoundingClientRect()
    if(rect.bottom<=top)continue
    if(rect.top>=top+list.clientHeight)break
    visible.push({sha:item.dataset.commitId,delta:rect.top-top})
  }
  return visible
}

export function restoreLog(list,anchors){
  if(!anchors?.length)return
  const items=new Map([...list.querySelectorAll('[data-commit-id]')].map(item=>[item.dataset.commitId,item]))
  for(const {sha,delta} of anchors){
    const item=items.get(sha)
    if(!item)continue
    list.scrollTop+=item.getBoundingClientRect().top-list.getBoundingClientRect().top-delta
    break
  }
}
