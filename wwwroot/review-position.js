// Keep only file coordinates, never code or comments. A tab survives the
// round trip to the editor even when a diff has left the in-memory cache.
export function reviewPositions(storage=()=>sessionStorage){
  const key='atlas.reviewPositions'
  const entries=new Map()
  try{
    const saved=JSON.parse(storage().getItem(key)||'[]')
    if(Array.isArray(saved))for(const item of saved.slice(-96)){
      if(typeof item?.scope!=='string'||typeof item.path!=='string'||
        !Number.isFinite(item.top)||!Number.isFinite(item.left))continue
      if(item.folds&&!Array.isArray(item.folds.hunks))delete item.folds
      entries.set(JSON.stringify([item.scope,item.path]),item)
    }
  }catch{/* Storage is optional. */}
  return {
    last(scope){
      return [...entries.values()].findLast(item=>item.scope===scope)?.path
    },
    get(scope,path){return entries.get(JSON.stringify([scope,path]))},
    save(scope,path,scroll,folds){
      if(!path||!scroll)return
      const id=JSON.stringify([scope,path])
      entries.delete(id)
      entries.set(id,{scope,path,top:scroll.scrollTop,left:scroll.scrollLeft,folds})
      if(entries.size>96)entries.delete(entries.keys().next().value)
      try{storage().setItem(key,JSON.stringify([...entries.values()]))}
      catch{/* Continue in memory when storage is blocked. */}
    }
  }
}
