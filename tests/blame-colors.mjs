// Optional browser regression. Uses the same Playwright setup as review-switch.mjs.
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {resolve} from 'node:path'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {createServer} from 'node:net'
import {setTimeout as wait} from 'node:timers/promises'
const {chromium}=createRequire(resolve('.atlas/browser/package.json'))('playwright-core')
const probe=createServer().listen(0,'127.0.0.1')
await once(probe,'listening')
const {port}=probe.address()
await new Promise(done=>probe.close(done))
const base='http://127.0.0.1:'+port
const browser=await chromium.launch({executablePath:process.env.CODEATLAS_CHROMIUM||
  process.env['ProgramFiles(x86)']+'/Microsoft/Edge/Application/msedge.exe',headless:true})
const server=spawn('dotnet',[process.argv[2]||'bin/Release/net10.0/CodeAtlas.dll','--port',String(port),'--watch','0'],{windowsHide:true})
try{
  for(let i=0;i<70;i++){try{if((await fetch(base)).ok)break}catch{}await wait(200)}
  const page=await browser.newPage({viewport:{width:1440,height:1120}})
  const errors=[]
  page.on('pageerror',e=>errors.push(e.message))
  page.setDefaultTimeout(7000)
  await page.goto(base)
  const cells=page.locator('#code .blame[data-commit]')
  await cells.first().waitFor()
  const palette=()=>cells.evaluateAll(nodes=>nodes.map(el=>({
    id:el.dataset.commit,title:el.title,fill:getComputedStyle(el).backgroundColor
  })))
  const rows=await palette()
  const fills=new Map()
  for(const {id,title,fill} of rows){
    assert.match(title,/2026-12-\d\d 09:00:00 UTC/)
    if(fills.has(id))assert.equal(fill,fills.get(id))
    fills.set(id,fill)
  }
  assert.equal(new Set(fills.values()).size,4)
  const intensity=rows.sort((a,b)=>a.title.split(' · ')[1].localeCompare(b.title.split(' · ')[1]))
    .map(r=>Number(r.fill.match(/, (\d+)\)$/)[1]))
  assert.deepEqual(intensity,[...intensity].sort((a,b)=>a-b))
  await page.locator('#code [data-fold]').last().click()
  for(const {id,fill} of await palette())assert.equal(fill,fills.get(id))
  await page.keyboard.press('Alt+b')
  assert.equal(await cells.count(),0)
  await page.keyboard.press('Alt+b')
  await cells.first().waitFor()
  const id=await cells.first().getAttribute('data-commit')
  await cells.first().locator('.clip').click()
  await page.locator('#reviews .rd-header').waitFor()
  assert.equal(new URLSearchParams(new URL(page.url()).hash.slice(1)).get('commit'),id)
  assert.deepEqual(errors,[])
  console.log('PASS: age scale, full timestamps, folds, Blame toggle and exact commit click')
}finally{server.kill();await browser.close()}
