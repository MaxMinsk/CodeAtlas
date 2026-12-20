// A fresh clone can reuse external metadata, never the previous checkout's source.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {copyFileSync,existsSync,mkdirSync,mkdtempSync,readdirSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname,join,resolve} from 'node:path'

const backend=resolve(process.argv[2]??'bin/Release/net10.0/CodeAtlas.dll')
const root=mkdtempSync(join(tmpdir(),'Atlas Unity packages '))
const repo=join(root,'import'),clean=join(root,'clones','clean'),cache=join(root,'cache')
const run=(cmd,args,cwd=root)=>execFileSync(cmd,args,{cwd,encoding:'utf8',stdio:'pipe'}).trim()
const git=(...args)=>run('git',args,repo)
function write(file,data){
  mkdirSync(dirname(file),{recursive:true})
  writeFileSync(file,typeof data==='string'?data:JSON.stringify(data))
}
function revision(version){
  write(join(repo,'Packages/manifest.json'),{dependencies:{'com.demo.math':version}})
  write(join(repo,'Packages/packages-lock.json'),{dependencies:{'com.demo.math':{version,source:'registry'}}})
  git('add','Assets','Packages','ProjectSettings')
  git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','--no-gpg-sign','-qm',version)
  return git('rev-parse','HEAD')
}
function check(path,sha,expected,...flags){
  const output=run('dotnet',[backend,'--unity-auto','--repo',path,'--ref',sha,'--offline','--benchmark','--cache-dir',cache,...flags])
  assert.match(output,/excludedAssemblies = 1\b/,output)
  assert.match(output,new RegExp('unresolvedExternal = '+expected+'\\b'),output)
  assert.match(output,new RegExp(' '+expected+' Roslyn errors'),output)
  assert.match(output,flags.includes('--no-cache')?/Disk cache: disabled/:/Disk cache: saved/,output)
}
try{
  write(join(root,'NuGet.Config'),'<configuration><packageSources><clear/></packageSources></configuration>')
  write(join(root,'MathKit.csproj'),'<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>')
  write(join(root,'MathKit.cs'),'public static class MathKit { public static int Value => 42; }')
  run('dotnet',['build','MathKit.csproj','-c','Release'])
  write(join(repo,'ProjectSettings/ProjectVersion.txt'),'m_EditorVersion: 6000.9.77f1')
  write(join(repo,'ProjectSettings/ProjectSettings.asset'),'PlayerSettings:\n  scriptingDefineSymbols:\n    Standalone: HAS_FLAG')
  write(join(repo,'Assets/Game/Game.asmdef'),{name:'Game',references:['MathKit'],versionDefines:[
    {name:'com.demo.math',expression:'1.2.3',define:'HAS_MATH'}]})
  write(join(repo,'Assets/Game/Score.cs'),'#if !HAS_MATH || !HAS_FLAG\n#error Missing define\n#endif\nclass Score { int Total => MathKit.Value; }')
  write(join(repo,'Assets/Mobile/Mobile.asmdef'),{name:'Mobile',includePlatforms:['Android']})
  write(join(repo,'Assets/Mobile/Mobile.cs'),'#error Not part of Editor')
  git('init','-q','-b','develop')
  const next=revision('1.3.0'),current=revision('1.2.3')
  git('clone','-q','--no-checkout',repo,clean)
  const scripts=join(repo,'Library/ScriptAssemblies')
  mkdirSync(scripts,{recursive:true})
  copyFileSync(join(root,'bin/Release/net10.0/MathKit.dll'),join(scripts,'MathKit.dll'))
  check(clean,current,1)
  check(repo,current,0)
  check(clean,current,0)
  check(clean,next,1,'--unity-refs',clean)
  // Git returns the physical checkout root, e.g. /private/var for /var on macOS.
  const aliases=join(root,'links')
  mkdirSync(aliases)
  const kind=process.platform==='win32'?'junction':'dir'
  const viaParent=join(aliases,'parent'),alias=join(aliases,'linked clean project')
  symlinkSync(dirname(clean),viaParent,kind)
  symlinkSync(join(viaParent,'clean'),alias,kind)
  check(clean,next,1,'--unity-refs',alias,'--no-cache')
  check(clean,current,1,'--no-cache')
  const packs=join(cache,'unity-packages')
  const [pack]=readdirSync(packs)
  write(join(packs,pack,'MathKit.dll.sha256'),'invalid')
  const other=join(root,'another clone')
  git('clone','-q','--no-checkout',repo,other)
  check(other,current,1)
  assert(!existsSync(join(clean,'Library')))
  console.log('PASS clean clone, import without Bee, cached packages, changed lock, disabled/corrupt cache and Editor settings')
}finally{rmSync(root,{recursive:true,force:true,maxRetries:3})}
