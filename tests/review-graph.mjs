import {execFileSync} from 'node:child_process'
import {join} from 'node:path'
import {rmSync,mkdtempSync,readFileSync,writeFileSync,copyFileSync,cpSync} from 'node:fs'
import {tmpdir} from "node:os"
const project=mkdtempSync(join(tmpdir(),"CodeAtlas graph check "))
const cwd=execFileSync('node',['tests/unity-scale.mjs',process.argv[2]||'42000'],{encoding:'utf8'}).trim()
try{
for(const file of ["CodeAtlas.csproj","global.json"]){
  copyFileSync(file,join(project,file))
}
cpSync("src",join(project,"src"),{recursive:true})
// Exercise internal graph accessors in a separate build without exposing a test API.
const source=readFileSync("src/Program.cs","utf8")
const shared=source.indexOf("static class LocalSession")
if(shared<0)throw Error("Program.cs layout changed")
writeFileSync(join(project,"src","Program.cs"),readFileSync("tests/review-graph.cs.txt","utf8")+source.slice(shared))
execFileSync("dotnet",["build","-c","Release","-o","out"],{cwd:project,stdio:"inherit"})
const git=(...args)=>execFileSync('git',args,{cwd,encoding:'utf8'}).trim()
const head=git('rev-parse','HEAD')
const path='Assets/Module0/Unit0.cs'
const s=git('show','HEAD:'+path).replace('=> 42;', '{int value=41; return value+1;}')+'\n'
execFileSync('git',['fast-import','--quiet'],{cwd,input:['commit refs/heads/develop','committer Load <load@example.invalid> 1710000001 +0000','data 4','test','from '+head,'M 100644 inline '+path,'data '+Buffer.byteLength(s),s,'','done',''].join('\n')})
execFileSync('dotnet',[join(project,'out','CodeAtlas.dll'),cwd,join(cwd,'cache')],{stdio:'inherit',env:{...process.env,DOTNET_GCHeapHardLimit:'78000000'}})
}finally{rmSync(project,{recursive:true,force:true,maxRetries:3});rmSync(cwd,{recursive:true,force:true,maxRetries:3})}
