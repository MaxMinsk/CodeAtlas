// Check the actual sidecar resource directory, both before and after packaging.
import {readFileSync, readdirSync, statSync} from 'node:fs'
import {join,resolve} from 'node:path'
import assert from 'node:assert/strict'

const root=resolve(process.argv[2]||'desktop/backend')
const read=path=>readFileSync(join(root,path),'utf8')
const fail=(path,reason)=>{throw Error(reason+': '+path)}
for(const file of ['LICENSE','THIRD_PARTY_NOTICES.md','wwwroot/JetBrainsMono-LICENSE.txt',
  'wwwroot/Lucide-LICENSE.txt','wwwroot/vendor/NOTICE.txt']){
  assert.equal(read(file),readFileSync(file,'utf8'),'Missing or modified notice: '+file)
}
const rust=read('RUST-NOTICES.txt')
for(const name of ['tauri','tauri-plugin-updater','serde','zip']){
  assert(rust.includes('https://crates.io/crates/'+name+'/'),'Missing Rust notice for '+name)
}
assert.match(rust,/Permission is hereby granted/)
if(rust.includes('https://crates.io/crates/objc2/')){
  const notice=readFileSync('desktop/licenses/objc2.txt','utf8').trim().replaceAll('\r\n','\n')
  assert(rust.replaceAll('\r\n','\n').includes(notice),'Missing objc2 MIT notice in macOS bundle')
}
const dotnet=read('DOTNET-NOTICES.txt')
assert(dotnet.includes('.NET SDK (Roslyn)'))
const deps=JSON.parse(read('CodeAtlas.deps.json'))
const packs=Object.keys(deps.libraries).filter(id=>id.startsWith('runtimepack.'))
assert(packs.length>=2,'Expected a self-contained runtime with ASP.NET Core')
for(const id of packs){
  assert(dotnet.includes(id.slice('runtimepack.'.length).replace('/',' ')),'Missing notices for '+id)
}
for(const file of ['CodeAtlas.dll','Microsoft.CodeAnalysis.CSharp.dll','wwwroot/index.html',
  'wwwroot/app.js','wwwroot/vendor/markdown.js','wwwroot/jetbrains.woff2']){
  assert(statSync(join(root,file)).size>0,'Empty desktop asset: '+file)
}
const unexpected=/^(?:\.git|\.atlas|\.env(?:\..*)?|Library|node_modules|Sample|tests|package(?:-lock)?\.json|global\.json|jsconfig\.json|Unity.*\.dll|.*\.(?:pfx|pem|key|pdb|cs|atlas|zip|dmg|rsp))$/i
function inspect(folder){
  for(const item of readdirSync(join(root,folder),{withFileTypes:true})){
    const path=join(folder,item.name)
    if(unexpected.test(item.name)||item.isSymbolicLink())fail(path,'Unexpected desktop resource')
    if(item.isDirectory())inspect(path)
  }
}
inspect('')
console.log('PASS packaged notices, runtime packs and desktop resources for '+deps.runtimeTarget.name)
