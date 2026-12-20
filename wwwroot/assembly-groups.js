// Folder boundaries take precedence over namespaces. Keep repository paths
// case-sensitive even on Windows: the graph belongs to the selected Git tree.
const category=/^(features?|common)$/i
const container=/^(scripts?|runtime|editor|tests?)$/i
const role=/^(runtime|editor|tests?|editmode|playmode|integration|public|internal|implementation[s]?|interfaces?|contracts?|api|cheats|debug|mocks?|zenject)$/i

function describe({name,path=null}){
  const dirs=(path||'').split(/[\\/]/).filter(Boolean).slice(0,-1)
  const assets=dirs.findLastIndex(part=>/^assets$/i.test(part))
  const start=assets+1
  const marker=dirs.findIndex((part,i)=>i>=start&&category.test(part))
  if(marker>=0){
    let index=marker+1
    while(index<dirs.length&&container.test(dirs[index]))index++
    if(index<dirs.length){
      const family=/^common$/i.test(dirs[marker])?'Common':'Features'
      return {name,scope:dirs.slice(0,marker).join('/'),label:family+'.'+dirs[index]}
    }
  }

  // Split packages and nested projects, but let Runtime, Editor and Tests
  // siblings share an assembly family even if their subfolders differ.
  const boundary=dirs.findIndex((part,i)=>i>=start&&(category.test(part)||container.test(part)))
  const scope=dirs.slice(0,boundary>=0?boundary:dirs.length).join('/')
  const parts=name.split('.')
  const family=parts.findIndex(part=>category.test(part))
  if(family>=0&&parts[family+1]){
    parts[family]=/^common$/i.test(parts[family])?'Common':'Features'
    return {name,scope,label:parts.slice(0,family+2).join('.')}
  }
  while(parts.length>2&&role.test(parts.at(-1)))parts.pop()
  return {name,scope,base:parts.join('.')}
}

/** @param {{name:string,path?:string|null}[]} assemblies
 *  @returns {{name:string,members:string[]}[]} */
export function assemblyGroups(assemblies){
  const scopes=new Map()
  for(const assembly of assemblies){
    const row=describe(assembly)
    if(!scopes.has(row.scope))scopes.set(row.scope,new Map())
    scopes.get(row.scope).set(row.name,row)
  }

  const groups=[],counts=new Map()
  for(const [scope,rows] of scopes){
    const byLabel=new Map()
    const families=new Set()
    for(const {name,base} of rows.values())if(base&&base!==name)families.add(base)
    for(const {name,label,base} of rows.values()){
      let key=label||base
      if(!label&&!families.has(base)){
        // Match additional submodules to the nearest declared prefix, without
        // collapsing independent families or grouping by a vendor name alone.
        let prefix=base
        while(prefix.lastIndexOf('.')>prefix.indexOf('.')){
          prefix=prefix.slice(0,prefix.lastIndexOf('.'))
          if(rows.has(prefix)||families.has(prefix)){key=prefix;break}
        }
      }
      if(!byLabel.has(key))byLabel.set(key,[])
      byLabel.get(key).push(name)
    }
    for(const [label,members] of byLabel){
      if(members.length<2)continue
      groups.push({label,scope,members:members.sort()})
      counts.set(label,(counts.get(label)||0)+1)
    }
  }
  return groups.map(({label,scope,members})=>({
    name:counts.get(label)>1?label+' · '+(scope||'/'):label,members
  })).sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0)
}
