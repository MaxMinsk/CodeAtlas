// A tab-local LRU. Keep at most one revision of each PR per account. A lookup
// is just a preview, followed by revalidation against the GitHub provider.
export function reviewCache(serverId,{limit=12,budget=12*1024*1024,maxAge=300000}={}){
  const entries=new Map()
  let size=0
  function key(row){
    if(row.source!=='github'||!row.accountId||!row.number||!row.repo)return null
    return JSON.stringify([serverId(),row.repo,row.number,row.accountId])
  }
  function remove(id){
    const previous=entries.get(id)
    if(previous){size-=previous.weight;entries.delete(id)}
  }
  function save(row,data){
    const id=key(row)
    if(!id)return
    remove(id)
    if(row.accountId!==data.accountId||!data.headSha||row.number!==data.pull?.number)return
    // Budget text in JS code units including overhead for small records.
    const weight=1024+data.body.length+data.files.reduce((n,f)=>n+200+f.path.length+(f.patch?.length||0),0)
      +data.comments.reduce((n,c)=>n+300+c.body.length,0)
    if(weight>budget)return
    size+=weight
    entries.set(id,{data,weight,time:Date.now()})
    while(size>budget||entries.size>limit)remove(entries.keys().next().value)
  }
  function peek(row){
    const id=key(row),entry=entries.get(id)
    if(!entry)return
    const {data}=entry
    // The queue can carry an updated timestamp without the GitHub head SHA.
    if(Date.now()-entry.time>maxAge||(row.headSha&&row.headSha!==data.headSha)||
      (row.date&&row.date>data.pull.date)||row.state!==data.pull.state||row.title!==data.pull.title){
      remove(id)
      return
    }
    return entry
  }
  function get(row){
    const entry=peek(row)
    if(entry){
      const id=key(row)
      entries.delete(id)
      entries.set(id,entry)
    }
    return entry
  }
  // Navigation to Code replaces the page. Leave only the identity of the
  // verified diff in this tab. Patches and comments stay on the backend.
  const returnKey='atlas.reviewReturn'
  function remember(row,data,route){
    try{
      sessionStorage.removeItem(returnKey)
      if(!key(row)||!data.diffKey||data.pullHead||data.accountId!==row.accountId)return
      sessionStorage.setItem(returnKey,JSON.stringify({route,server:serverId(),time:Date.now(),
        account:data.accountId,head:data.headSha,diff:data.diffKey}))
    }catch{/* Storage is optional. */}
  }
  async function recover(initial,route,request){
    if(initial.source!=='github'||!initial.repo||initial.prCommit)return
    try{
      const saved=JSON.parse(sessionStorage.getItem(returnKey))
      if(!saved||saved.route!==route||saved.server!==serverId()||Date.now()-saved.time>maxAge)return
      sessionStorage.removeItem(returnKey)
      const {repo,number,source}=initial
      const {preview}=await request('pull/preview',{repo,number,knownDiff:saved.diff})
      if(!preview?.diffKey||preview.diffKey!==saved.diff||preview.accountId!==saved.account||
        preview.headSha!==saved.head||preview.pull?.number!==number||preview.filesReused)return
      const row={...preview.pull,repo,source,accountId:saved.account}
      save(row,preview)
      if(peek(row))return row
    }catch{/* An expired entry or an older server falls back to the normal load. */}
  }
  return {save,get,peek,remember,recover,remove:row=>remove(key(row)),clear(){entries.clear();size=0}}
}

export function mergeReview(fresh,cached){
  if(!fresh.filesReused)return fresh
  if(!cached?.diffKey||cached.diffKey!==fresh.diffKey||fresh.headSha!==cached.headSha||
    fresh.accountId!==cached.accountId||fresh.pull.number!==cached.pull.number)
    throw Error('The cached diff changed. Refresh to load the latest review.')
  return {...fresh,files:cached.files}
}
