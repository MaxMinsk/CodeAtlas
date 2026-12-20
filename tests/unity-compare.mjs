// node tests/unity-compare.mjs capture .atlas/bee.json server.dll --repo repo --ref SHA --unity-refs project
// node tests/unity-compare.mjs capture .atlas/git.json server.dll --sample .atlas/bee.json --repo repo --ref SHA
// node tests/unity-compare.mjs compare .atlas/bee.json .atlas/git.json
// Snapshots are disabled unless --cache-dir <folder> is explicitly provided.
// Saves local coordinates and symbol names, never source lines. Keep reports in the ignored .atlas folder.
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {readFileSync,writeFileSync} from 'node:fs'
import {createServer} from 'node:net'
import {once} from 'node:events'
import {setTimeout as pause} from 'node:timers/promises'

const [mode,path,...args]=process.argv.slice(2)
const read=file=>JSON.parse(readFileSync(file,'utf8'))
const coord=(file,line,column)=>file+':'+line+':'+column
const hit=h=>coord(h.file,h.line,h.column)
const categories=['assemblies','dependencies','declarations','navigation','crossAssembly','sample','usages','calls','implementations','anchors']
const sizes=r=>Object.fromEntries(categories.map(key=>[key,r[key].length]))

async function capture(){
  const backend=args.shift()
  const sampleAt=args.indexOf('--sample')
  const sample=sampleAt<0?null:read(args.splice(sampleAt,2)[1])
  assert(args.includes('--repo')&&args.includes('--ref'),'Pass --repo and --ref')
  const probe=createServer().listen(0,'127.0.0.1')
  await once(probe,'listening')
  const origin='http://127.0.0.1:'+probe.address().port
  const port=String(probe.address().port)
  await new Promise(done=>probe.close(done))
  const cache=args.includes('--cache-dir')?[]:['--no-cache']
  const child=spawn('dotnet',[backend,'--unity','--offline',...cache,'--watch','0','--port',port,...args],{windowsHide:true})
  const closed=once(child,'close')
  child.stdout.resume()
  child.stderr.resume()
  async function get(route,params={}){
    const res=await fetch(origin+'/api/'+route+'?'+new URLSearchParams(params),{signal:AbortSignal.timeout(30000)})
    assert.equal(res.status,200,route)
    return res.json()
  }
  try{
    for(let i=0;i<3600;i++){
      assert.equal(child.exitCode,null,'Backend exited before indexing completed')
      const status=await get('status',{details:true}).catch(e=>{
        if(e.cause?.code!=='ECONNREFUSED')throw e
      })
      if(status){
        assert(!status.stats.error,status.stats.error)
        if(status.ready&&!status.stats.busy){
          if(sample)assert.equal(sample.sha,status.sha,'Reference snapshot is on another commit')
          return await inspect(status,get,sample?.sample)
        }
      }
      await pause(250)
    }
    throw Error('Index timeout')
  }finally{
    if(child.exitCode===null) child.kill()
    await closed
  }
}

async function inspect({sha,stats,files},get,sample){
  const {assemblies}=await get('assemblies',{sha})
  const result={sha,source:stats.unityHealth.source,files:files.length,errors:stats.progress.errors,
    health:stats.unityHealth,unresolved:[...new Set(assemblies.flatMap(a=>a.unresolvedExternal??[]))].sort(),
    diagnostics:Object.fromEntries(stats.diagnostics.map(group=>[group.code,group.count])),
    references:stats.references,elapsed:stats.elapsed,unity:stats.unity,cache:stats.cache.state}
  console.log(path,result)
  const names=new Map(),members=new Map(),owners=new Map(),tokens=new Map(),sites=[]
  // A token can point into any other file. Collect declarations before resolving uses.
  for(const file of files){
    const {lines,tokens:rows,members:entries,assembly}=await get('file',{sha,path:file,blame:false})
    owners.set(file,assembly)
    const name=(line,column,length)=>coord(file,line,column)+' '+lines[line-1].slice(column-1,column-1+length)
    for(const {declaration:d,implementations,count} of entries){
      const key=name(d.line,d.column,d.length)
      names.set(d.id,key)
      members.set(key,{id:d.id,kind:d.kind,assembly,implementations,count,cross:0})
    }
    rows.forEach((row,i)=>{
      for(const t of row??[]){
        if(t.id==null)continue
        const position=coord(file,i+1,t.start+1)
        tokens.set(position,t.id)
        if(t.declaration){
          if(!names.has(t.id))names.set(t.id,name(i+1,t.start+1,t.length))
        }else sites.push({position,id:t.id,assembly})
      }
    })
  }
  const target=id=>{
    assert(names.has(id),'Token target has no declaration: '+id)
    return names.get(id)
  }
  const navigation=[],crossAssembly=[]
  for(const {position,id,assembly} of sites){
    const key=target(id),edge=position+' -> '+key
    navigation.push(edge)
    const member=members.get(key)
    if(member&&member.assembly!==assembly){
      crossAssembly.push(edge)
      member.cross++
    }
  }
  // Keep the same method sample when a binding disappears. Include high-traffic
  // cross-assembly targets plus ordinary callers from every active assembly.
  const methods=[...members].filter(([,v])=>v.kind==='Method')
  sample??=assemblies.flatMap(({name})=>methods.filter(([,v])=>v.assembly===name)
    .sort(([a,x],[b,y])=>y.cross-x.cross||y.count-x.count||a.localeCompare(b,'en'))
    .slice(0,10).map(([key])=>key))
  const selected=new Set(sample),usages=[],calls=[],implementations=[],anchors=[],checked=[]
  for(const [key,m] of members){
    if(!m.implementations&&!selected.has(key))continue
    const s=await get('symbol/'+m.id,{sha})
    assert.equal(s.id,m.id)
    assert.equal(key,hit(s.declaration)+' '+s.declaration.text.slice(s.declaration.column-1,s.declaration.column-1+s.declaration.length))
    for(const impl of s.implementations)implementations.push(key+' -> '+target(impl.id))
    if(!selected.has(key))continue
    checked.push(key)
    for(const use of s.usages){
      usages.push(hit(use)+' -> '+key)
      if(owners.get(use.file)!==m.assembly){
        assert.equal(tokens.get(hit(use)),m.id,'Cross-assembly usage does not navigate to its declaration')
        anchors.push(hit(use)+' -> '+key)
      }
    }
    for(const call of s.calls)calls.push(key+' @ '+hit(call)+' -> '+target(call.id))
  }
  const details={assemblies:assemblies.map(a=>a.name),dependencies:assemblies.flatMap(a=>a.references.map(b=>a.name+' -> '+b)),
    declarations:[...names.values()],navigation,crossAssembly,sample:checked,usages,calls,implementations,anchors}
  for(const values of Object.values(details))values.sort()
  console.log(sizes(details))
  return {...result,...details}
}
function compare(a,b){
  assert.equal(a.sha,b.sha,'Cannot compare different commits')
  console.log(path,'vs',args[0],{errors:[a.errors,b.errors],references:[a.references,b.references]})
  const rows={}
  for(const key of categories){
    const before=a[key],after=b[key]
    // Count duplicate edges (e.g. shared inherited implementations).
    let i=0,j=0,matched=0
    while(i<before.length&&j<after.length){
      if(before[i]===after[j]){matched++;i++;j++}
      else if(before[i]<after[j])i++
      else j++
    }
    rows[key]={reference:before.length,compared:after.length,matched,missing:before.length-matched,extra:after.length-matched}
  }
  console.table(rows)
}
if(mode==='capture')writeFileSync(path,JSON.stringify(await capture()))
else if(mode==='compare')compare(read(path),read(args[0]))
else throw Error('Usage: capture <report.json> <backend.dll> [--sample report.json] --repo ... --ref ... OR compare <reference.json> <candidate.json>')
