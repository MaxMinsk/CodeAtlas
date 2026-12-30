import {spawnSync} from 'node:child_process'
import {appendFileSync,existsSync,readdirSync} from 'node:fs'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'

const units=['file-find','drafts','review-navigation','review-assemblies','editor-desktop',
  'diff-preferences','diff-pairing','repository-settings','assembly-groups','assembly-map','commit-graph']
const common=['branches','local-review','agent','deltas','unity-fallback']
const staticUi=['review-loading','review-files','diff-folding','review-stream','launcher']
const smoke=[...staticUi,'review-return']
const profiles={
  quick:['unit-js','markdown'],
  backend:['unit','cache-robustness',...common,'local-index','agent-size','agent-check','agent-contracts','markdown-assets','incremental',
    'reviews','diagnostics','commits','preview','revision-pool','review-queue'],
  desktop:[...common,'commits','review-queue','unity','unity-compilations','unity-defines','unity-plugins'],
  smoke,
  browser:[...smoke,'local-flow','local-search','hover','assembly-browser','review-context','file-history','diff-workflow']
}

export function plan(profile,args){
  const suites=Object.hasOwn(profiles,profile)&&profiles[profile]
  if(!suites)throw Error('Choose a profile: '+Object.keys(profiles).join(', '))
  if(args.length===1&&args[0]==='--list')return suites.map(name=>({name}))
  const selected=[]
  let dll
  for(let i=0;i<args.length;i++){
    const arg=args[i]
    if(arg==='--dll'&&!dll&&args[i+1]&&!args[i+1].startsWith('-')){
      dll=resolve(args[++i])
      continue
    }
    if(!suites.includes(arg))throw Error('Unknown suite or option '+arg+' for '+profile+'. Choose: '+suites.join(', '))
    if(!selected.includes(arg))selected.push(arg)
  }
  const steps=[]
  const node=(name,...params)=>steps.push({name,command:process.execPath,args:params})
  const dotnet=(name,...params)=>steps.push({name,command:'dotnet',args:params})
  let built=false
  for(const name of selected.length?selected:suites){
    if(name==='unit-js'){
      const files=readdirSync('tests').filter(f=>f.endsWith('.test.mjs')).sort()
      node(name,'--test',...units.map(f=>'tests/'+f+'.mjs'),...files.map(f=>'tests/'+f))
    }else if(name==='unit'){
      dotnet(name,'run','--project','tests/Unit','-c','Release')
    }else if(name==='markdown'||staticUi.includes(name)){
      node(name,'tests/'+name+'.mjs')
    }else{
      if(!dll){
        dotnet('build','build','-c','Release','-warnaserror','-o','.atlas/test-backend')
        dll=resolve('.atlas/test-backend/CodeAtlas.dll')
        built=true
      }
      if(!built&&!existsSync(dll))throw Error('Backend not found: '+dll)
      node(name,'tests/'+name+'.mjs',dll)
    }
  }
  return steps
}

function run(profile,args){
  const steps=plan(profile,args)
  const rows=[]
  for(const step of steps){
    if(!step.command){console.log(step.name);continue}
    const start=performance.now()
    console.log('\n▶ '+step.name)
    const result=spawnSync(step.command,step.args,{stdio:'inherit',windowsHide:true})
    const seconds=((performance.now()-start)/1000).toFixed(1)
    rows.push('| '+step.name+' | '+(result.status===0?'PASS':'FAIL')+' | '+seconds+' s |')
    if(result.status!==0){
      console.error('Failed: '+step.name+' — '+(result.error?.message||result.signal||'exit '+result.status))
      process.exitCode=result.status||1
      break
    }
  }
  if(!rows.length)return
  const summary=['### CodeAtlas · '+profile,'','| Suite | Result | Time |','| --- | --- | ---: |',...rows,''].join('\n')
  console.log('\n'+summary)
  if(process.env.GITHUB_STEP_SUMMARY)appendFileSync(process.env.GITHUB_STEP_SUMMARY,summary+'\n')
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{run(process.argv[2],process.argv.slice(3))}
  catch(error){console.error(error.message);process.exitCode=1}
}
