import {readRepositorySetting} from './repository-settings.js'

async function digest(value){
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value))
  return Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('')
}

// Git supplies both blob IDs and modes up front. GitHub supplies a patch
// and the file SHA. Counts or an incomplete patch alone cannot prove equality.
export async function reviewVersions(source,{files,headSha,baseSha}){
  const ids=new Map()
  if(!headSha||!globalThis.crypto?.subtle)return ids
  const git=source==='git'||source==='demo'
  const revision='r:'+await digest(JSON.stringify([headSha,baseSha]))
  await Promise.all(files.map(async file=>{
    const {path,previousPath,status,contentId,additions,deletions,patch}=file
    const complete=git?contentId:patch&&!file.truncated&&!file.binary
    const version=complete?'v:'+await digest(JSON.stringify([path,previousPath,status,contentId,
      additions,deletions,!!file.binary,git?null:patch])):revision
    ids.set(path,{key:await digest(path),version})
  }))
  return ids
}

// The scope spans pushes. Only a digest of each path and its last explicitly
// viewed version goes into storage. Keep changed entries until re-reviewed.
export function reviewMarks({scope,stats,head,ids,saved,workspace,warn},storage=()=>localStorage){
  const viewed=new Set(),updated=new Set()
  const desktop=Array.isArray(saved)
  const keyFor=repository=>'atlas.review.'+JSON.stringify([repository,...scope])
  const key=keyFor(stats.repositoryKey||stats.name)
  const entries=new Map()
  let reset=false,legacy
  if(!desktop||!saved.length)try{
    const value=JSON.parse(readRepositorySetting(stats,keyFor,storage()))
    if(value?.head&&Array.isArray(value.paths))legacy=value
    if(!desktop)saved=value?.versions
  }catch{/* Storage is optional. */}
  if(Array.isArray(saved))for(const pair of saved){
    if(Array.isArray(pair)&&pair.length===2&&typeof pair[0]==='string'&&typeof pair[1]==='string'&&
      /^[\da-f]{64}$/.test(pair[0])&&/^[rv]:[\da-f]{64}$/.test(pair[1]))entries.set(pair[0],pair[1])
  }
  function saveBrowser(){
    try{storage().setItem(key,JSON.stringify({versions:[...entries].slice(-3000)}))}
    catch{warn()}
  }
  function save(path,version){
    entries.delete(path)
    if(version)entries.set(path,version)
    if(desktop)void workspace.viewed(JSON.stringify(scope),path,version).then(ok=>{if(!ok)warn()})
  }
  if(legacy){
    // Older releases stored paths without proof. Upgrade only on that head.
    for(const path of new Set(legacy.paths)){
      const id=ids.get(path)
      if(!id)continue
      if(legacy.head===head)save(id.key,id.version)
      else reset=true
    }
    if(entries.size)saveBrowser()
  }
  for(const [path,id] of ids){
    const prior=entries.get(id.key)
    if(prior===id.version)viewed.add(path)
    else if(prior?.startsWith('v:')&&id.version.startsWith('v:'))updated.add(path)
    else if(prior)reset=true
  }
  function toggle(path){
    if(!viewed.delete(path))viewed.add(path)
    updated.delete(path)
    const id=ids.get(path)
    if(!id)return warn()
    save(id.key,viewed.has(path)?id.version:null)
    if(!desktop)saveBrowser()
  }
  return {viewed,updated,reset,toggle}
}
