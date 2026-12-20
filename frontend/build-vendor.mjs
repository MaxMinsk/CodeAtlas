// Commit the generated files for offline .NET-only installations.
import {build} from 'esbuild'
import {readFileSync, readdirSync, writeFileSync} from 'node:fs'
const packages=new Set()
for(const [source,target,format] of [['markdown-vendor.mjs','markdown','esm'],['mermaid-frame.js','mermaid-frame','iife'],
  ['graph-force.mjs','graph-force','esm']]){
  const result=await build({entryPoints:['frontend/'+source],outfile:'wwwroot/vendor/'+target+'.js',format,
    bundle:true,platform:'browser',target:'es2022',minify:true,legalComments:'eof',metafile:true,
    define:{'process.env.NODE_ENV':'"production"'}})
  for(const file of Object.keys(result.metafile.inputs)){
    const pkg=file.match(/^node_modules\/(?:.*\/node_modules\/)?((?:@[^/]+\/)?[^/]+)/)?.[0]
    if(pkg)packages.add(pkg)
  }
}
let licenses=''
for(const path of [...packages].sort()){
  const file=readdirSync(path).find(x=>/^licen[sc]e(?:\.md|\.txt)?$/i.test(x))
  const info=JSON.parse(readFileSync(path+'/package.json'))
  licenses+=info.name+' '+info.version+'\n'+(file?readFileSync(path+'/'+file,'utf8').trim():info.license)+'\n\n'
}
writeFileSync('wwwroot/vendor/NOTICE.txt',licenses.trimEnd()+'\n')
