import {assemblyGroups} from './assembly-groups.js'

function category({name,path}){
  if(/(?:^|[./\\-])(?:tests?|test[s]?runner|editmodetests|playmodetests)(?:[./\\-]|$)/i.test(name+'/'+(path||'')))return 2
  return /(?:^|[./\\-])editor(?:[./\\-]|$)/i.test(name+'/'+(path||''))?1:0
}

// Numeric IDs belong to one snapshot. A group may legitimately share its name
// with a member (e.g. Cuesta.Map), so never use display names as group IDs.
export function assemblyMap(assemblies){
  const units=assemblies.map((a,i)=>({...a,i,type:category(a),lines:a.lines??0,refs:[],used:[]}))
  const byName=new Map(units.map(n=>[n.name,n]))
  for(const n of units)for(const ref of new Set(n.references)){
    const target=byName.get(ref)
    if(!target||target===n)continue
    n.refs.push(target.i)
    target.used.push(n.i)
  }
  const groups=assemblyGroups(assemblies).map(({name,members},index)=>{
    const i=units.length+index
    const ids=members.map(key=>byName.get(key).i)
    for(const id of ids)units[id].group=i
    return {i,name,members:ids,type:3}
  })
  const all=units.concat(groups)
  function project({clustered,expanded,focus,selected,hidden,excluded=null,revealed=-1}){
    const nodes=new Map(),owner=new Map(),edges=[]
    for(const unit of units){
      if(hidden.has(unit.type)||excluded?.has(unit.i)&&unit.i!==revealed)continue
      const id=clustered&&unit.i!==revealed&&unit.group!=null&&!expanded.has(unit.group)?unit.group:unit.i
      owner.set(unit.i,id)
      if(!nodes.has(id))nodes.set(id,{...all[id],lines:0,files:0,children:[],refs:new Map(),used:new Map(),internal:0})
      const node=nodes.get(id)
      node.children.push(unit.i)
      node.files+=unit.files
      node.lines+=unit.lines
    }
    for(const [id,source] of owner){
      const from=nodes.get(source)
      for(const target of units[id].refs){
        const to=nodes.get(owner.get(target))
        if(!to)continue
        if(from===to){from.internal++;continue}
        from.refs.set(to.i,(from.refs.get(to.i)||0)+1)
        to.used.set(source,from.refs.get(to.i))
      }
    }
    if(clustered&&expanded.size&&!focus){
      // Drill into a feature without pulling in the whole transitive graph.
      const keep=new Set()
      for(const n of nodes.values())if(expanded.has(n.group)){
        keep.add(n.i)
        for(const id of n.refs.keys())keep.add(id)
        for(const id of n.used.keys())keep.add(id)
      }
      if(keep.size)for(const id of nodes.keys())if(!keep.has(id))nodes.delete(id)
    }
    const current=nodes.get(owner.get(selected)??selected)||nodes.values().next().value
    if(focus&&current)for(const id of nodes.keys())
      if(id!==current.i&&!current.refs.has(id)&&!current.used.has(id))nodes.delete(id)
    let references=0,visible=0
    for(const node of nodes.values()){
      visible+=node.children.length
      references+=node.internal
      for(const [id,count] of node.refs){
        if(!nodes.has(id)||focus&&node!==current&&id!==current.i)continue
        edges.push([node.i,id,count])
        references+=count
      }
    }
    return {nodes,edges,owner,current,visible,references,focus,expanded}
  }
  return {units,groups,all,byName,project}
}
