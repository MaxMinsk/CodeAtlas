// Generate notices from the packages used by this build, without recording host paths.
import {execFileSync} from 'node:child_process'
import {readFileSync,readdirSync,writeFileSync} from 'node:fs'
import {dirname,join} from 'node:path'

export function writeNotices(root,backend){
  const read=file=>readFileSync(file,'utf8').replace(/^\uFEFF/,'')
  const run=(command,...args)=>execFileSync(command,args,{cwd:root,encoding:'utf8',maxBuffer:64*1024*1024})
  const {Properties:paths}=JSON.parse(run('dotnet','msbuild','CodeAtlas.csproj',
    '-getProperty:NuGetPackageRoot','-getProperty:NetCoreRoot'))
  const deps=JSON.parse(read(join(backend,'CodeAtlas.deps.json')))
  const runtime=[]
  function collect(label,dir){
    const files=readdirSync(dir).filter(f=>/^(?:license|third-?party-?notices)\.txt$/i.test(f)).sort()
    if(files.length<2)throw Error('Missing runtime notices for '+label)
    runtime.push(label,...files.map(f=>read(join(dir,f))))
  }
  collect('.NET SDK (Roslyn)',paths.NetCoreRoot)
  for(const key of Object.keys(deps.libraries)){
    if(key.startsWith('runtimepack.')){
      const [name,version]=key.slice('runtimepack.'.length).split('/')
      collect(name+' '+version,join(paths.NuGetPackageRoot,name.toLowerCase(),version))
    }
  }
  writeFileSync(join(backend,'DOTNET-NOTICES.txt'),runtime.join('\n\n'))

  const target=/^host: (\S+)/m.exec(run('rustc','-vV'))?.[1]
  if(!target)throw Error('Cannot determine native Rust target')
  const {packages}=JSON.parse(run('cargo','metadata','--manifest-path','desktop/Cargo.toml',
    '--format-version','1','--locked','--filter-platform',target))
  const notices=[],texts=new Map()
  // These locked crates publish the terms upstream, outside the crate archive.
  const supplemental=new Map([
    ...['block2 0.6.2','dispatch2 0.3.1','objc2 0.6.5','objc2-encode 4.1.0','objc2-exception-helper 0.1.1',
      ...['app-kit','core-foundation','core-graphics','foundation','io-surface','osa-kit','quartz-core','web-kit']
        .map(framework=>'objc2-'+framework+' 0.3.2')].map(label=>[label,'objc2']),
    ['alloc-stdlib 0.3.0','alloc-stdlib'],
    ['tauri-plugin 2.8.1','tauri-plugin'],
    ['webview2-com 0.39.1','webview2-com'],
    ['webview2-com-sys 0.39.1','webview2-com'],
    ['webview2-com-macros 0.8.1','webview2-com']
  ])
  for(const pkg of packages.filter(p=>p.source)){
    const label=pkg.name+' '+pkg.version
    const dir=dirname(pkg.manifest_path)
    const files=readdirSync(dir,{withFileTypes:true})
      .filter(f=>f.isFile()&&/^(?:licen[cs]e|notice|unlicense|copying|copyright)(?:[._-]|$)/i.test(f.name))
      .map(f=>f.name).sort()
    if(pkg.license_file&&!files.includes(pkg.license_file))files.push(pkg.license_file)
    notices.push(label+' — '+(pkg.license||'See supplied license')+'\nhttps://crates.io/crates/'+pkg.name+'/'+pkg.version)
    for(const file of files){
      const text=read(join(dir,file)).trim()
      if(!texts.has(text))texts.set(text,[])
      texts.get(text).push(label)
    }
    if(!files.length){
      const name=supplemental.get(label)
      // selectors and cssparser distribute under the same MPL 2.0 text.
      const mpl=label==='selectors 0.41.0'&&packages.find(p=>p.name==='cssparser'&&p.license==='MPL-2.0')
      if(!name&&!mpl){
        console.warn('No standalone license text in crate archive:',label)
        continue
      }
      const text=read(mpl?join(dirname(mpl.manifest_path),'LICENSE'):join(root,'desktop','licenses',name+'.txt')).trim()
      if(!texts.has(text))texts.set(text,[])
      texts.get(text).push(label)
    }
  }
  for(const [text,labels] of texts)notices.push(labels.join(', ')+'\n\n'+text)
  writeFileSync(join(backend,'RUST-NOTICES.txt'),notices.join('\n\n'))
}
