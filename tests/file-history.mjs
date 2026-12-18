// Optional browser regression. Uses the Playwright setup from tests/review-switch.mjs.
// node tests/file-history.mjs [path/to/CodeAtlas.dll]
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
server.stderr.on('data',data=>process.stderr.write(data))
try{
  for(let i=0;i<70;i++){try{if((await fetch(base)).ok)break}catch{}await wait(200)}
  const page=await browser.newPage({viewport:{width:1440,height:720}})
  const errors=[]
  page.on('pageerror',e=>errors.push(e.message))
  page.setDefaultTimeout(10000)
  await page.addInitScript(()=>localStorage.setItem('atlas.reviewFlow','single'))
  await page.goto(base)
  const dialog=page.locator('#file-history')
  const versions=dialog.locator('[data-version]')
  const version=author=>versions.filter({hasText:author})
  const sha=author=>version(author).getAttribute('data-version')
  const from=dialog.locator('#fh-from'),to=dialog.locator('#fh-to')
  const additions=dialog.locator('.rd-add .rd-code')
  async function checkDiff(expected,excluded){
    await dialog.locator('.rd-header').waitFor()
    for(const text of expected)await additions.filter({hasText:text}).first().waitFor()
    for(const text of excluded)assert.equal(await additions.filter({hasText:text}).count(),0,text)
  }
  async function position(scroll,selected){
    return {url:page.url(),top:await page.locator(scroll).evaluate(el=>el.scrollTop),
      line:await page.locator(selected).textContent()}
  }
  async function closeHistory(){
    await page.keyboard.press('Escape')
    await dialog.waitFor({state:'hidden'})
  }
  // The four demo revisions introduce combat, events, the guard and armor, in that order.
  const events='_events.Publish',guard='target.IsDead',armor='target.Armor'
  const codePosition=()=>position('#code','#code .current')
  const line=page.locator('#code [data-line="30"] .lineno')
  await line.evaluate(el=>el.scrollIntoView({block:'center'}))
  await line.click()
  await page.locator('#code .current[data-line="30"]').waitFor()
  const code=await codePosition()
  assert(code.top>0,'Exercise restoration of a scrolled editor')
  await page.locator('#fileHistory').click()
  await dialog.waitFor()
  await versions.nth(3).waitFor()
  assert.equal(await versions.count(),4)
  await checkDiff([armor],[events,guard])
  await version('Mia Chen').click()
  await checkDiff([events],[guard,armor])
  assert.equal(await to.inputValue(),await sha('Mia Chen'))
  await to.selectOption(await sha('Sofia Rossi'))
  await from.selectOption(await sha('Mia Chen'))
  await checkDiff([guard,armor],[events])
  await dialog.locator('.sd-status').filter({hasText:'C#'}).waitFor()
  await page.screenshot({path:'.atlas/file-history.png'})
  await dialog.locator('.fh-swap').click()
  await dialog.locator('.rd-remove .rd-code').filter({hasText:armor}).waitFor()
  await dialog.locator('.fh-author').selectOption('Alex Morgan')
  assert.equal(await dialog.locator('[data-version]:visible').count(),1)
  await version('Alex Morgan').click({modifiers:['Shift']})
  await checkDiff([events],[guard,armor])
  await closeHistory()
  assert.deepEqual(await codePosition(),code)
  console.log('PASS Code file history, arbitrary versions and return to editor')

  // PR #102 predates the armor change on develop. Only the branch scope includes it.
  await page.locator('#pulls').click()
  await page.locator('[data-row="1"]').click()
  await page.locator('#reviews .sd-status').filter({hasText:'C#'}).waitFor()
  assert.equal(await page.locator('#reviews .rv-number').textContent(),'#102')
  const reviewPosition=()=>position('#reviews .rd-scroll','#reviews .rd-selected')
  await page.locator('#reviews .rd-add .rd-number').nth(1).click()
  await page.waitForURL(url=>new URLSearchParams(url.hash.slice(1)).has('diffLine'))
  const review=await reviewPosition()
  await page.locator('#reviews .rd-header .rd-history').click()
  await dialog.waitFor()
  await checkDiff([guard],[events,armor])
  assert.equal(await versions.count(),1)
  const head=await sha('Noah Kim')
  await dialog.locator('[data-scope="branch"]').click()
  await versions.nth(3).waitFor()
  assert.equal(await versions.count(),4)
  assert.equal(await version('Sofia Rossi').count(),1)
  await to.selectOption(head)
  await from.selectOption(await sha('Alex Morgan'))
  await checkDiff([events,guard],[armor])
  await dialog.locator('.sd-status').filter({hasText:'C#'}).waitFor()
  await dialog.locator('.rd-split-button').click()
  await dialog.locator('.rd-split').waitFor()
  await page.screenshot({path:'.atlas/file-history-pr.png'})
  await dialog.locator('[data-scope="pull"]').click()
  await versions.nth(1).waitFor({state:'detached'})
  await checkDiff([guard],[events,armor])
  assert.equal(await versions.count(),1)
  assert.equal(await to.inputValue(),head)
  await closeHistory()
  assert.equal(await page.locator('#reviews .rv-number').textContent(),'#102')
  assert.deepEqual(await reviewPosition(),review)
  await page.locator('#reviews .rd-comment-action').click()
  const draft=page.locator('#reviews .rd-input')
  await draft.fill('Pending review comment')
  await page.locator('#reviews .rd-history').click()
  await dialog.locator('.rd-header').waitFor()
  await dialog.locator('.fh-back').click()
  await dialog.waitFor({state:'hidden'})
  assert.equal(await draft.inputValue(),'Pending review comment')
  await page.locator('#reviews .rd-cancel').click()
  assert.deepEqual(errors,[])
  console.log('PASS PR-only history, develop history, comparison and return to review')
}finally{server.kill();await browser.close()}
