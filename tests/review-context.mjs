// Local Starfall demo in Edge. See tests/review-switch.mjs for Playwright setup.
// node tests/review-context.mjs [path/to/CodeAtlas.dll]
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
  const page=await browser.newPage({viewport:{width:1280,height:720}})
  page.setDefaultTimeout(10000)
  const errors=[],filters=[],searches=[]
  page.on('pageerror',e=>errors.push(e.message))
  page.on('request',req=>{
    const url=new URL(req.url())
    if(url.pathname==='/api/pulls')filters.push(url.searchParams.get('author'))
    if(url.pathname==='/api/search')searches.push(url.searchParams.get('sha'))
  })
  const at=s=>page.locator(s)
  const review=at('#reviews')
  const draft=review.locator('.rd-input')
  const message='Check the side effects before merging'
  const author=review.locator('#rv-author')
  const queue=review.locator('.rv-list')
  const outside=review.locator('.rv-outside')
  await page.goto(base)
  await at('#fileHistory').waitFor()
  await at('#pulls').click()
  await queue.locator('[data-row="1"]').click()
  await review.locator('.sd-status').filter({hasText:'C#'}).waitFor()
  const field=review.locator('.rd-code [data-type-hint]').filter({hasText:/^IsDead$/}).first()
  await field.hover()
  assert.equal(await review.locator('#type-tip .type').innerText(),'bool')
  await page.mouse.move(3,3)
  await review.locator('#type-tip').waitFor({state:'detached'})
  await review.locator('.rd-add .rd-number').nth(1).click()
  await review.locator('.rd-comment-action').click()
  await draft.fill(message)
  const anchor=new URL(page.url()).hash
  const sha=new URLSearchParams(anchor.slice(1)).get('diffHead')
  assert.match(sha,/^[a-f0-9]{40}$/)
  const intact=async()=>{
    assert.equal(await review.locator('.rv-number').innerText(),'#102')
    assert.equal(await draft.inputValue(),message)
    assert.equal(new URL(page.url()).hash,anchor)
  }

  await review.locator('[data-rv="queue"]').click()
  await author.waitFor()
  const initial=filters.length
  await author.fill('Sofia')
  // Typing a partial name should not fire the old 450 ms search.
  await wait(600)
  assert.equal(filters.length,initial)
  assert.equal(await queue.locator('[data-row]').count(),3)
  await author.press('Enter')
  await queue.getByText('No matching pull requests.').waitFor()
  assert.equal(filters.at(-1),'Sofia')
  assert.match(await outside.innerText(),/#102 is outside/)
  await intact()
  await author.fill('Sofia Rossi')
  await author.press('Enter')
  await queue.locator('[data-row]').filter({hasText:'#103'}).waitFor()
  assert.equal(filters.at(-1),'Sofia Rossi')
  assert.equal(await queue.locator('[data-row]').count(),1)
  assert(await outside.isVisible())
  await intact()
  await outside.locator('[data-rv="reset"]').click()
  await queue.locator('.rv-current').filter({hasText:'#102'}).waitFor()
  assert.equal(await author.inputValue(),'')
  assert.equal(await outside.isVisible(),false)
  assert.equal(await queue.locator('[data-row]').count(),3)
  await intact()
  console.log('PASS author confirmation, empty and filtered queues, reset, active PR and draft')

  const input=at('#overlay .query input')
  searches.length=0
  await draft.press('Control+k')
  await input.waitFor()
  assert.match(await at('#searchSnapshot').innerText(),new RegExp('PR #102 · '+sha.slice(0,8)))
  await input.press('Escape')
  await input.waitFor({state:'hidden'})
  await intact()
  // Escape queues a close event. It must not cancel the next search.
  for(let i=0;i<3;i++){
    await draft.press('Control+k')
    await input.waitFor()
    await input.press('Escape')
    await input.waitFor({state:'hidden'})
  }
  await draft.press('Control+k')
  await input.fill('BaseDamage')
  await at('#suggest').getByText('BaseDamage',{exact:false}).first().waitFor()
  assert(searches.length>0&&searches.every(value=>value===sha))
  await input.press('Enter')
  await at('.rv-draft-exit [data-rv="keep"]').click()
  await page.waitForURL(url=>url.searchParams.get('revision')===sha)
  await at('#code .current').filter({hasText:'BaseDamage'}).waitFor()
  assert.match(new URLSearchParams(new URL(page.url()).hash.slice(1)).get('file'),/Fireball\.cs$/)
  assert.equal(new URL(page.url()).searchParams.get('pullHead'),sha)
  await at('#pulls').click()
  await draft.waitFor()
  await intact()
  assert.deepEqual(errors,[])
  console.log('PASS revision-bound search, Escape and navigation back to the same draft')
}finally{server.kill();await browser.close()}
