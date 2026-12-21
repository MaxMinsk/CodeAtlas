// Optional browser integration. See tests/review-switch.mjs for Playwright setup.
import {createRequire} from 'node:module'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as cp from 'node:child_process'
import {tmpdir} from 'node:os'
import {once} from 'node:events'
import {setTimeout as wait} from 'node:timers/promises'

const {chromium}=createRequire(path.resolve('.atlas/browser/package.json'))('playwright-core')
const exe=path.resolve(process.argv[2]||'bin/Release/net10.0/CodeAtlas.dll')
const baseDir=fs.mkdtempSync(path.join(tmpdir(),'atlas-review-'))
const env={...Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key))),
  GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:path.join(baseDir,'config')}
const dir=path.join(fs.mkdtempSync(path.join(baseDir,'project-')),'Starfall-agent')
fs.mkdirSync(dir)
const git=(...args)=>cp.execFileSync('git',['-c','user.name=Fixture','-c','user.email=fixture@example.invalid',...args],{env,cwd:dir,stdio:'pipe'})
const write=(name,text)=>fs.writeFileSync(path.join(dir,name),text)
let child,browser
try{
  git('init','-b','develop')
  fs.mkdirSync(path.join(dir,'Assets/Scripts'),{recursive:true})
  const file='Assets/Scripts/SaveGame.cs'
  const code='using System;\n\nnamespace Starfall;\n\npublic sealed class SaveGame\n{\n    public int CurrentScore { get; private set; }\n\n    public void CompleteMission(int reward)\n    {\n        CurrentScore += reward;\n    }\n}\n'
  write(file,code)
  write('MissionTests.cs','namespace Starfall;\nclass MissionTests { [NUnit.Framework.Test] public void AwardsPoints(){ new SaveGame().CompleteMission(10); } }\n')
  git('add','.')
  git('commit','-qm','initial')
  git('switch','-c','feature/save-game')
  write(file,code.replace('CurrentScore += reward;', 'if (reward <= 0) return;\n        CurrentScore += reward * 2;'))
  write('Assets/Scripts/Settings.cs','class Settings { public const int Multiplier = 2; }\n')
  write('README.md','New docs')
  child=cp.spawn('dotnet',[exe,'--desktop','--repo',dir,'--ref','HEAD','--no-cache'],{windowsHide:true,env})
  child.stderr.pipe(process.stderr)
  let address
  child.stdout.on('data',b=>{address=b.toString().match(/http:\/\/127.0.0.1:\d+/)?.[0]||address})
  browser=await chromium.launch({executablePath:process.env.CODEATLAS_CHROMIUM||process.env['ProgramFiles(x86)']+'/Microsoft/Edge/Application/msedge.exe'})
  const p=await browser.newPage({viewport:{width:1260,height:640}})
  const errors=[]
  p.on('pageerror',e=>{errors.push(e.message);console.log(e.message)})
  p.setDefaultTimeout(5000)
  for(let i=0;i<160&&!address;i++)await wait(100)
  assert(address)
  await p.goto(address+'/#file=Assets%2FScripts%2FSaveGame.cs&line=11')
  await p.locator('#checkoutPull:enabled').waitFor({timeout:15000})
  await p.locator('.workspaceNav [data-rv=local]').hover()
  await p.locator('.workspaceNav [data-rv=local]').click()
  await p.locator('.rv-slot .rd-file-path').first().waitFor()
  const impact=p.locator('#localReview [data-impact]')
  await impact.click()
  const report=p.locator('.lc-analysis[open]')
  await report.locator('[data-group=tests]').waitFor({timeout:30000})
  assert.match(await report.locator('[data-group=tests]').innerText(),/1$/)
  await report.locator('[data-group=tests]').click()
  await report.locator('.lc-hits button').first().click()
  await report.locator('.lc-source .rd-symbol').first().waitFor()
  assert.match(await report.innerText(),/MissionTests.cs/)
  await p.keyboard.press('Escape')
  await p.locator('.lc-diff .rd-symbol').filter({hasText:'CurrentScore'}).last().click({modifiers:['Control']})
  await p.waitForFunction(()=>document.querySelector('.lc-diff .rv-active-file')?.innerText.includes('namespace Starfall'))
  await p.locator('.rv-active-file .rd-symbol').filter({hasText:'CompleteMission'}).first().click({modifiers:['Alt']})
  await p.locator('.rv-hit-list button').first().click()
  await report.locator('.lc-source .rd-symbol').first().waitFor()
  await p.keyboard.press('Escape')
  await p.locator('#localReview [data-full]').click()
  await p.locator('.rv-active-file .rd-comment-action').click()
  await p.locator('.lc-range').selectOption('12')
  await p.locator('.rd-input').fill('Can we move this multiplier to the mission settings?')
  await p.locator('.rd-publish').click()
  await p.locator('.rd-comment').first().waitFor()

  const cli=(...args)=>JSON.parse(cp.execFileSync('dotnet',[exe,'agent',...args,'--repo',dir],{encoding:'utf8',env}))
  const note=cli('comments').items[0]
  cli('reply',note.id,'--body','I will move the multiplier to Settings and add a test for zero rewards.')
  const click=selector=>p.locator('#localReview '+selector).first().click()
  await click('[data-reload]')
  await p.locator('.rd-comment-reply').first().waitFor()

  await p.locator('[data-agent]').click()
  assert.match(await p.locator('.lc-preview textarea').inputValue(),/#L11-L12/)

  await click('[data-cancel]')
  await click('[data-rv=viewed]')
  await p.reload()
  await p.locator('#checkoutPull:enabled').waitFor({timeout:15000})
  if(!await p.locator('#localReview[open]').count())await p.locator('.workspaceNav [data-rv=local]').click()
  await p.locator('.lc-file').first().waitFor()
  assert.equal(await p.locator('#localReview .rv-progress').innerText(),'1 of 3 viewed')
  await click('[data-rv=hide-viewed]')
  assert.equal(await p.locator('.lc-file').count(),2)
  await click('[data-rv=hide-viewed]')
  await click('[data-file="0"]')
  await click('[data-layout=list]')
  await click('[data-flow=single]')
  await p.locator('.rd-file-path').first().waitFor()
  assert.equal(await p.locator('#localReview .rd-file-path').count(),1)
  assert.match(await p.locator('.lc-diff').innerText(),/namespace Starfall/)
  await click('[data-flow=all]')
  await click('[data-layout=tree]')
  await p.waitForSelector('.lc-diff .rv-slot:nth-child(2) .rd-file-path')
  await p.locator('.lc-diff').evaluate(el=>el.scrollTop=el.scrollHeight)
  await p.waitForFunction(()=>document.querySelector('.lc-file[aria-current=true]').title==='README.md')
  await click('[data-step="-1"]')
  await p.waitForFunction(()=>document.querySelector('.lc-file[aria-current=true]').title.endsWith('Settings.cs'))
  await click('[data-file="0"]')
  await click('[data-full]')
  await p.waitForFunction(()=>document.querySelector('.rv-active-file').innerText.includes('namespace Starfall'))
  write(file,code.replace('CurrentScore += reward;', 'if (reward <= 0) return;\n        CurrentScore += reward * Settings.Multiplier;'))
  await click('[data-reload]')
  await p.locator('.rd-comment .rd-outdated').first().waitFor()
  assert.equal(await p.locator('#localReview .rv-progress').innerText(),'0 of 3 viewed')
  await p.locator('.lc-diff .rd-symbol').filter({hasText:'Multiplier'}).first().click({modifiers:['Control']})
  await p.waitForFunction(()=>document.querySelector('.lc-file[aria-current=true]')?.title.endsWith('Settings.cs'))
  await click('[data-file="0"]')
  await p.locator('.rd-comment .rd-outdated').first().scrollIntoViewIfNeeded()
  await click('[data-notes]')
  await p.locator('.lc-notes .rd-outdated').first().waitFor()
  git('restore',file)
  await click('[data-reload]')
  await p.locator('.lc-notes .rd-outdated').first().waitFor()
  await click('[data-resolve]')
  await p.getByText('Use + beside',{exact:false}).waitFor()
  assert.deepEqual(errors,[])
  console.log('PASS local file layouts, scrolling, replies and outdated anchors')
}finally{
  if(browser)await browser.close()
  if(child&&child.exitCode===null){
    const exit=once(child,'exit')
    child.stdin.end()
    await exit
  }
  fs.rmSync(baseDir,{recursive:true,force:true,maxRetries:3})
}
