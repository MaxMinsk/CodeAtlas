// Keep the vector used in the toolbar on a dark tile for the OS icon.
import {execFileSync} from 'node:child_process'
import {copyFileSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

const dir=mkdtempSync(join(tmpdir(),'atlas-icon-'))
try{
  const mark=readFileSync('wwwroot/atlas.svg','utf8')
  const tile=mark.replace('</defs>',`<linearGradient id="tile" x2=".45" y2="1">
    <stop stop-color="#242a43"/><stop offset="1" stop-color="#101526"/>
  </linearGradient></defs>
  <rect x="3" y="3" width="122" height="122" rx="28" fill="url(#tile)" stroke="#424969"/>
  <g transform="translate(13 15) scale(.8)">`).replace('</svg>','</g></svg>')
  const input=join(dir,'app.svg')
  writeFileSync(input,tile)
  execFileSync(process.execPath,['node_modules/@tauri-apps/cli/tauri.js','icon',input,'-o',dir],{stdio:'pipe'})
  for(const name of ['32x32.png','128x128.png','128x128@2x.png','icon.ico','icon.icns'])
    copyFileSync(join(dir,name),join('desktop/icons',name))
}finally{
  rmSync(dir,{recursive:true,force:true})
}
