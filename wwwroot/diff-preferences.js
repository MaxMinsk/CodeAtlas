// Keep a small per-tab history so Open in Code → Review can recover the
// layout. A change in the PR head invalidates viewed flags, not preferences.
export function createDiffPreferences(storage=()=>sessionStorage){
  const key='atlas.diffLayouts'
  const modes=new Map()
  try {
    const saved=JSON.parse(storage().getItem(key)||'[]')
    if(Array.isArray(saved))for(const item of saved.slice(-32)){
      if(typeof item?.id==='string')modes.set(item.id,{
        split:item.split===true,wrap:item.wrap===true,splitWrap:item.splitWrap!==false
      })
    }
  }catch{/* The in-memory copy works when browser storage is blocked. */}
  return id=>{
    const state=modes.get(id)??{split:false,wrap:false,splitWrap:true}
    return {state,save(){
      modes.delete(id)
      modes.set(id,state)
      if(modes.size>32)modes.delete(modes.keys().next().value)
      try{storage().setItem(key,JSON.stringify(Array.from(modes,([id,value])=>({id,...value}))))}
      catch{/* Layout changes still persist across files in this review. */}
    }}
  }
}
