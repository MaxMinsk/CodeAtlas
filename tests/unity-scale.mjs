// Build a synthetic Git tree without writing thousands of working-copy files.
import {execFileSync} from 'node:child_process'
import {mkdtempSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

const count=Number(process.argv[2]||42000)
const missing=process.argv.includes('--missing')
// Model independent features importing one common assembly instead of a dependency chain.
const sibling=process.argv.indexOf('--siblings')
const width=sibling<0?100:Number(process.argv[sibling+1])
if(!Number.isInteger(width)||width<1||width>100000)throw Error('Use --siblings <files per assembly>')
if(!Number.isInteger(count)||count<2||count>100000)throw Error('Use 2..100000 files')
const cwd=mkdtempSync(join(tmpdir(),'CodeAtlas assembly load '))
const git=(args,opts={})=>execFileSync('git',args,{cwd,stdio:'pipe',...opts})
git(['init','-b','develop'])
const tree=['commit refs/heads/develop','committer Load <load@example.invalid> 1710000000 +0000','data 4','test']
function file(path,code){
  tree.push('M 100644 inline '+path,'data '+Buffer.byteLength(code),code)
}
for(let i=0;i<count;i++){
  const group=Math.floor(i/width), root='Assets/Module'+group+'/'
  const previous=sibling>=0&&i%width===0?0:i-1
  if(i%width===0){
    const references=group?['Module'+Math.floor(previous/width)]:[]
    if(group>1&&sibling<0)references.push('Module0')
    file(root+'Module'+group+'.asmdef',JSON.stringify({name:'Module'+group,references}))
  }
  file(root+'Unit'+i+'.cs','namespace Module'+group+';\npublic class Unit'+i+(missing?' : MissingSdk.Base'+i:'')+
    ' { public static int Value() => '+(i?'Module'+Math.floor(previous/width)+'.Unit'+previous+'.Value()':'42')+'; }\n')
}
tree.push('','done','')
git(['fast-import','--quiet'],{input:tree.join('\n')})
console.log(cwd)
