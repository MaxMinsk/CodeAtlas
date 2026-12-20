export const assemblyFile=path=>/\.(cs|asmdef|asmref)$/i.test(path)

// Keep a path per row for focus, but charge each distinct file only once.
export function assemblyPaths(files,parent){
  const paths=files.map(file=>{
    if(parent)return file.status==='added'?null:file.previousPath||file.path
    return file.status==='removed'?null:file.path
  })
  return {
    paths,
    unique:[...new Set(paths.filter(assemblyFile))],
    omitted:files.some((file,i)=>!paths[i]&&assemblyFile(file.path))
  }
}

export async function assemblyOwners(files,sha,request,signal,current){
  const owners=new Map()
  const changed=new Map()
  for(let i=0;i<files.length;i+=500){
    const batch=files.slice(i,i+500)
    const result=await request('assembly-owners',{sha},batch,signal)
    if(!current()||result.sha!==sha||result.owners?.length!==batch.length)
      throw Error('Snapshot changed. Reopen the map.')
    batch.forEach((file,j)=>{
      const name=result.owners[j]
      owners.set(file,name)
      if(name)changed.set(name,(changed.get(name)||0)+1)
    })
  }
  return {
    changed,
    partial:files.some(path=>!owners.get(path)),
    focus:path=>owners.get(path)||changed.keys().next().value
  }
}

// Release the previous button immediately, even while a status poll is pending.
export function mapRequests(){
  let pending
  function cancel(){
    pending?.controller.abort()
    pending?.finish()
  }
  function start(button){
    const repeated=pending?.button===button
    cancel()
    if(repeated)return null
    const controller=new AbortController()
    const {innerHTML,title}=button
    function finish(){
      if(pending?.controller!==controller)return
      pending=null
      delete button.dataset.waiting
      button.title=title
      button.innerHTML=innerHTML
    }
    pending={controller,button,finish}
    button.dataset.waiting='true'
    button.title='Cancel opening the assembly map'
    return {signal:controller.signal,finish}
  }
  return {start,cancel}
}
