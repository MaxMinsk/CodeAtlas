// Local Edge/Chromium integration check. Use the setup from review-switch.mjs.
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
const errors=[]
try{
  for(let i=0;i<70;i++){try{if((await fetch(base)).ok)break}catch{}await wait(200)}
  const page=await browser.newPage({viewport:{width:960,height:600}})
  page.on('pageerror',e=>errors.push(e.message))
  page.setDefaultTimeout(5000)
  const loc=s=>page.locator('#reviews '+s)
  await page.goto(base)
  await page.locator('#fileHistory').waitFor()
  await page.locator('#pulls').click()
  await loc('[data-row="1"]').click()
  await loc('.sd-status').filter({hasText:'C#'}).waitFor()
  await page.waitForFunction(()=>{
    const row=document.querySelector('#reviews .rd-add')
    return row && row.getBoundingClientRect().bottom<=innerHeight
  })
  const selected=loc('.rd-selected .rd-code')
  const input=loc('.rd-find input')
  const side=loc('.rd-find select')
  await loc('.rd-add .rd-number').nth(1).click()
  await page.keyboard.press('Control+f')
  await input.fill('weapon.Power')
  await selected.filter({hasText:'weapon.Power'}).waitFor()
  assert.equal(new URL(page.url()).hash.includes('diffLine=30'),true)
  await side.selectOption('LEFT')
  await page.waitForURL(url=>url.hash.includes('diffLine=27')&&url.hash.includes('diffSide=LEFT'))
  assert.deepEqual(await side.locator('option').allTextContents(),['Head','Base'])
  assert.equal(await loc('.rd-open').innerText(),'Open current · L30')
  assert(await loc('.rd-open').isEnabled())
  await side.selectOption('RIGHT')
  await input.press('Escape')
  await input.waitFor({state:'hidden'})
  assert.equal(await loc('.rd-comment-action').isDisabled(),true)
  await page.evaluate(()=>{navigator.clipboard.writeText=async value=>{window.copied=value}})
  for(const split of [false,true]){
    if(split)await loc('.rd-split-button').click()
    if(split){
      await loc('.rd-left .rd-code').filter({hasText:'TakeDamage'}).first().click()
      assert.equal(await loc('.rd-open').innerText(),'Open current · L22')
      const labels=loc('.rd-column-labels')
      assert.match(await labels.locator('.rd-previous').innerText(),/^Base/)
      assert.match(await labels.locator('.rd-current').innerText(),/^Head/)
      const scroll=loc('.rd-scroll')
      await scroll.evaluate(e=>e.scrollTop=e.scrollHeight)
      assert(Math.abs((await labels.boundingBox()).y-(await scroll.boundingBox()).y)<1)
    }
    const row=split?'.rd-right .sd-extra':'.sd-extra'
    await loc(row).filter({hasText:'weapon.Power'}).locator('.rd-number').nth(1).click()
    if(!await loc('[data-rv=copy]').isVisible())await loc('[data-rv=summary]').click()
    await loc('[data-rv=copy]').click()
    const url=await page.evaluate(()=>window.copied)
    assert(url.includes('diffLine=30') && url.includes('diffSide=RIGHT'))
    const verify=await browser.newPage({viewport:{width:960,height:600}})
    verify.on('pageerror',e=>errors.push(e.message))
    await verify.goto(url)
    await verify.locator('#reviews .rd-selected .rd-code').filter({hasText:'weapon.Power'}).waitFor({timeout:5000})
    if(split){
      await verify.locator('#reviews .rd-split-button[aria-pressed=false]').click()
      await verify.locator('#reviews .rd-left .rd-code').filter({hasText:'TakeDamage'}).first().click()
      await verify.locator('#reviews .rd-open').filter({hasText:'Open current · L22'}).click()
      await verify.locator('#code .current[data-line="22"]').filter({hasText:'TakeDamage'}).waitFor()
    }
    await verify.close()
  }
  await loc('.rd-add .rd-number').nth(1).click()
  await loc('.rd-comment-action').click()
  await loc('.rd-input').fill('Draft while searching')
  await loc('.rd-find-toggle').click()
  await input.fill('ApplyDamage')
  await loc('.rd-find [role=status]').filter({hasText:'/ 3'}).waitFor()
  const before=await page.url()
  await input.press('Enter')
  assert.notEqual(page.url(),before)
  await input.press('Shift+Enter')
  await page.waitForURL(before)
  await input.press('Escape')
  assert.equal(await loc('.rd-input').inputValue(),'Draft while searching')
  await loc('.rd-cancel').click()
  await page.setViewportSize({width:900,height:600})
  await page.evaluate(async()=>{
    const {renderDiff}=await import('/diff.js')
    const host=document.createElement('div')
    document.querySelector('#reviews').replaceChildren(host)
    host.style.height='500px'
    const file={path:'Assets/SomeLongPathToASpecificFeature/Runtime/Long.txt',patch:'@@ -2001 +2001 @@\n-previous\n+updated'}
    const after=Array.from({length:5000},(_,i)=>'Line '+(i+1))
    after[2000]='updated'
    window.testDiff=renderDiff(host,{file,onOpen:()=>{},comparison:{path:file.path,sha:'a',current:()=>true,
      load:async()=>({path:file.path,afterSha:'a',oldLength:5000,after,removed:['previous'],
        blocks:[{oldStart:2001,newStart:2001,oldCount:1,newCount:1}]})}})
  })
  await loc('.sd-full:enabled').waitFor()
  await loc('.rd-find-toggle').click()
  await input.fill('Line 4321')
  await selected.filter({hasText:'Line 4321'}).waitFor()
  assert((await loc('.sd-extra').count())<1000)
  await loc('.rd-split-button').click()
  await selected.filter({hasText:'Line 4321'}).waitFor()
  await input.fill('previous')
  assert.equal(await loc('.rd-find [role=status]').textContent(),'No results')
  await side.selectOption('LEFT')
  await selected.filter({hasText:'previous'}).waitFor()
  assert(await loc('.rd-open').isDisabled())
  assert.match(await loc('.rd-open').getAttribute('title'),/removed/)
  await page.evaluate(async()=>{
    const {renderDiff}=await import('/diff.js')
    const host=document.querySelector('.rd-host')
    const file={path:'Fallback.txt',patch:'@@ -5 +5 @@\n-lost\n+found'}
    window.testDiff=renderDiff(host,{file,onMissingLine:(line,side)=>window.missing=[line,side],
      comparison:{path:file.path,sha:'a',current:()=>true,load:async()=>{throw Error('unavailable')}}})
    await testDiff.focusLine(20,'LEFT')
    testDiff.find()
  })
  assert.deepEqual(await page.evaluate(()=>window.missing),[20,'LEFT'])
  await loc('.rd-find-scope').filter({hasText:'Patch only'}).waitFor()
  await input.fill('found')
  await selected.filter({hasText:'found'}).waitFor()
  // If the comparison arrives late, scrolling while it loads takes priority.
  const top=await page.evaluate(async()=>{
    const {renderDiff}=await import('/diff.js')
    const host=document.querySelector('.rd-host')
    const file={path:'Delayed.txt',patch:'@@ -2001 +2001 @@\n-previous\n+updated'}
    const after=Array.from({length:2001},(_,i)=>'Line '+(i+1))
    after[2000]='updated'
    let resume
    const pending=new Promise(done=>resume=done)
    const diff=renderDiff(host,{file,autoReveal:true,folds:{full:true},
      comparison:{path:file.path,sha:'a',current:()=>true,load:()=>pending}})
    const port=host.querySelector('.rd-scroll')
    port.dispatchEvent(new WheelEvent('wheel',{deltaY:10}))
    resume({path:file.path,afterSha:'a',oldLength:2001,after,removed:['previous'],
      blocks:[{oldStart:2001,newStart:2001,oldCount:1,newCount:1}]})
    await diff.restoring
    await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)))
    return port.scrollTop
  })
  assert.equal(top,0)
  assert.deepEqual(errors,[])
  console.log('PASS full-context links, initial change reveal, side-aware search, preserved drafts and virtual lines')
}finally{server.kill();await browser.close()}
