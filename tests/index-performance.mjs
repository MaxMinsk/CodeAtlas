// Example: node tests/index-performance.mjs --repo <path> --ref HEAD --unity
// INDEX_WORKERS=1,2,4,8 and INDEX_ROUNDS=3 override the defaults.
import {execFileSync} from 'node:child_process'
import {resolve} from 'node:path'

const args=process.argv.slice(2)
const workers=[...new Set((process.env.INDEX_WORKERS||'1,4').split(',').map(Number))]
const rounds=Number(process.env.INDEX_ROUNDS||3)
if(!args.includes('--repo')||args.includes('--index-workers')||
  !Number.isInteger(rounds)||rounds<1||rounds>20||
  workers.some(n=>!Number.isInteger(n)||n<1||n>16))
  throw Error('Pass --repo <path>, INDEX_WORKERS (1..16) and INDEX_ROUNDS (1..20).')
const out=resolve('.atlas/index-probe')
execFileSync('dotnet',['build','tests/Unit','-c','Release','-o',out],{stdio:'inherit'})
const dll=resolve(out,'CodeAtlas.Unit.dll')
const results=[]
let baseline
for(let round=0;round<rounds;round++){
  // Alternate order to avoid crediting the second configuration for warm OS caches.
  for(const n of round%2?[...workers].reverse():workers){
    const output=execFileSync('dotnet',[dll,'profile',...args,'--index-workers',String(n)],
      {encoding:'utf8',windowsHide:true,maxBuffer:8*1024*1024})
    const line=output.split(/\r?\n/).find(s=>s.startsWith('INDEX_PROBE '))
    if(!line)throw Error('Missing index measurements')
    const sample=JSON.parse(line.slice('INDEX_PROBE '.length))
    const {metrics:m,digest,calls,implementations}=sample
    const identity=JSON.stringify([digest,m.sha,m.files,m.symbols,m.LineCount,m.References,m.Errors,m.Skipped,calls,implementations])
    if(baseline&&identity!==baseline)throw Error('Snapshot or semantic results changed. Check the ref and compiler inputs.')
    if(!baseline)console.log({sha:m.sha,digest,files:m.files,symbols:m.symbols,lines:m.LineCount,
      references:m.References,calls,implementations,errors:m.Errors,skipped:m.Skipped})
    baseline=identity
    const t=m.Timings
    const result={round:round+1,workers:n,ms:m.ms,cpuMs:m.cpuMs,peakMiB:m.peakMiB,
      graphMs:t.graphMs,prepareMs:t.prepareMs,declarationsMs:t.declarationsMs,referencesMs:t.referencesMs,
      firstSemanticFileMs:t.firstSemanticFileMs}
    results.push(result)
    console.log(JSON.stringify(result))
  }
}
function median(data){
  if(data.includes(null))return null
  data.sort((a,b)=>a-b)
  return (data[Math.floor(data.length/2)]+data[Math.floor((data.length-1)/2)])/2
}
console.table(workers.map(n=>{
  const values=results.filter(item=>item.workers===n)
  const fields=Object.keys(values[0]).slice(2)
  return {workers:n,...Object.fromEntries(fields.map(key=>[key,median(values.map(v=>v[key]))]))}
}))
