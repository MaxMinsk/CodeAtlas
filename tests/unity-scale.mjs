// Build a synthetic Git tree without writing thousands of working-copy files.
import {execFileSync} from 'node:child_process'
import {mkdtempSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

const count=Number(process.argv[2]||42000)
const missing=process.argv.includes('--missing')
if(!Number.isInteger(count)||count<2||count>100000)throw Error('Use 2..100000 files')
const cwd=mkdtempSync(join(tmpdir(),'CodeAtlas assembly load '))
const git=(args,opts={})=>execFileSync('git',args,{cwd,stdio:'pipe',...opts})
git(['init','-b','develop'])
const tree=['commit refs/heads/develop','committer Load <load@example.invalid> 1710000000 +0000','data 4','test']
function file(path,code){
  tree.push('M 100644 inline '+path,'data '+Buffer.byteLength(code),code)
}
for(let i=0;i<count;i++){
  const group=Math.floor(i/100), root='Assets/Module'+group+'/'
  if(i%100===0){
    const references=group?['Module'+(group-1)]:[]
    if(group>1)references.push('Module0')
    file(root+'Module'+group+'.asmdef',JSON.stringify({name:'Module'+group,references}))
  }
  file(root+'Unit'+i+'.cs','namespace Module'+group+';\npublic class Unit'+i+(missing?' : MissingSdk.Base'+i:'')+
    ' { public static int Value() => '+(i?'Module'+Math.floor((i-1)/100)+'.Unit'+(i-1)+'.Value()':'42')+'; }\n')
}
tree.push('','done','')
git(['fast-import','--quiet'],{input:tree.join('\n')})
console.log(cwd)
