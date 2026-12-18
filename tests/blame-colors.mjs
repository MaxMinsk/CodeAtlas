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
  await page.locator('#code [data-fold]').last().click()
  const close=()=>page.locator('#reviews [data-rv="close"]').first().click()
  const hash=()=>new URLSearchParams(new URL(page.url()).hash.slice(1))
  const ordered=[...new Set(rows.map(row=>row.id))]
  const id=ordered[0], merged=ordered[1]
  const cell=sha=>page.locator('#code .blame[data-commit="'+sha+'"]').first()
  let requests=0
  page.on('request',request=>{if(new URL(request.url()).pathname==='/api/commit/pull')requests++})
  const popup=page.locator('#popup')
  const option=name=>popup.getByRole('button',{name,exact:true})
  await cell(merged).locator('.clip').click({button:'right'})
  await option('Open pull request').waitFor()
  assert.match(await popup.locator(':scope > .clip').textContent(),new RegExp(merged.slice(0,8)))
  assert(await popup.locator('.copy-location').isVisible())
  await option('Open commit').click()
  await page.locator('#reviews .rd-header').waitFor()
  assert.equal(hash().get('commit'),merged)
  assert.equal(requests,0)
  await close()
  await cell(merged).locator('small').click({button:'right'})
  await option('Open pull request').click()
  await page.locator('#reviews .rd-header').first().waitFor()
  assert.equal(hash().get('pr'),'101')
  await close()
  await cell(id).click({button:'right'})
  await option('Open pull request').click()
  await page.locator('#toast').filter({hasText:'No merged pull request'}).waitFor()
  assert.equal(await page.locator('#reviews[open]').count(),0)
  await page.locator('#code .line > pre').first().click({button:'right'})
  await popup.locator('.copy-location').waitFor()
  assert.equal(await option('Open commit').count(),0)
  assert.equal(await option('Open pull request').count(),0)
  await page.keyboard.press('Escape')
  assert.equal(requests,2)
  requests=0
  await cell(id).click()
  await page.locator('#reviews .rd-header').waitFor()
  assert.equal(hash().get('commit'),id)
  await close()
  await cell(merged).click()
  await page.locator('#reviews .rd-header').first().waitFor()
  assert.equal(hash().get('pr'),'101')
  assert.equal(hash().get('source'),'demo')
  assert.match(hash().get('diff'),/DamageService\.cs$/)
  const path=hash().get('diff')
  assert.equal(requests,2)
  await close()
  await cell(merged).click({modifiers:['Shift']})
  await page.locator('#reviews .rd-header').waitFor()
  assert.equal(hash().get('commit'),merged)
  assert.equal(requests,2)
  await close()
  await page.route('**/api/pull?*',route=>route.fulfill({status:403,json:{error:'No access'}}))
  await cell(merged).click()
  await page.locator('#reviews .rd-header').waitFor()
  assert.equal(hash().get('commit'),merged)
  assert.equal(requests,3)
  await close()
  // A merged PR not on page one, with a line that has moved since merge.
  const link={number:18,repo:'Demo/Starfall',source:'github',accountId:'me'}
  const text=await cell(merged).evaluate(el=>el.closest('.line').querySelector('pre').textContent)
  await page.route('**/api/commit/pull?*',route=>route.fulfill({json:link}))
  await page.route('**/api/pull?*',route=>route.fulfill({json:{
    pull:{number:18,author:'Ada',date:'2025-01-01',title:'Earlier change',state:'merged',url:''},
    body:'',base:'develop',head:'earlier',headSha:merged,accountId:'me',comments:[],files:[
      {path:'Other.txt',patch:'@@ -1 +1 @@\n-a\n+b',status:'modified',additions:1,deletions:1},
      {path,patch:'@@ -41,0 +42 @@\n+'+text,status:'modified',additions:1,deletions:0}
    ]}}))
  await cell(merged).click()
  await page.locator('#reviews .rd-selected.rd-add').waitFor().catch(async e=>{
    console.log({text,hash:String(hash()),errors,review:(await page.locator('#reviews').innerText()).slice(-500)})
    throw e
  })
  await page.locator('.rv-row.rv-current').filter({hasText:'Earlier change'}).waitFor()
  assert.equal(hash().get('pr'),'18')
  assert.equal(hash().get('diffLine'),'42')
  assert.equal(hash().get('diffSide'),'RIGHT')
  assert.equal(hash().get('diff'),path)
  assert.deepEqual(errors,[])
  console.log('PASS: age scale, folds, Blame menu, direct commit, merged PR, Shift+click and fallback')
}finally{server.kill();await browser.close()}
