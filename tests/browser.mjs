import {chromium} from 'playwright-core'
import {join} from 'node:path'

export function launchBrowser(){
  const edge=process.platform==='win32'&&process.env['ProgramFiles(x86)']
  const executablePath=process.env.CODEATLAS_CHROMIUM||
    (edge?join(edge,'Microsoft','Edge','Application','msedge.exe'):undefined)
  return chromium.launch({executablePath,headless:true,args:['--disable-background-networking']})
}
