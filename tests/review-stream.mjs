// Run with the browser setup documented in tests/review-switch.mjs.
import assert from 'node:assert/strict'
import {launchBrowser} from './browser.mjs'
import {resolve} from 'node:path'

const browser=await launchBrowser()
const page=await browser.newPage({viewport:{width:1450,height:900}})
const errors=[]
page.on('pageerror',e=>errors.push(e.message))
page.setDefaultTimeout(4000)
const loc=s=>page.locator(s)
const port=loc('.rv-stream')
const slot=i=>loc('[data-slot="'+i+'"]')
const file=i=>loc('[data-rvfile="'+i+'"]')
const control=n=>loc('[data-rv="'+n+'"]')
const repo='Studio/Starfall'
const items=['Mia Chen','Noah Kim','Daniel Park','Alex','Rina Wu','Max','Kate','Nicolas','Sue'].map((author,i)=>({
  number:18254-i,title:i===1?'Keep the daily reward timer in sync after a claim':'Update event rewards '+i,
  state:i===2?'merged':'open',author,date:'2026-12-11',url:''}))
const names=['RewardClock','RewardService','RewardView','RewardWidget','RewardsPresenter','RewardsScreen']
const files=Array.from({length:120},(_,i)=>{
  const name=names[i]||'Timer'+String(i).padStart(3,'0')
  const path='Assets/Features/'+(i<6?'Rewards/Runtime/':'Timers/Group'+Math.floor(i/10)+'/')+name+'.cs'
  return {path,status:'modified',additions:2,deletions:1,
    patch:['@@ -15,7 +15,8 @@','     public void Refresh(int remaining)','     {',
      '-        if (remaining < 0) return;','+        if (remaining <= 0) return;',
      '+        _timer.Reset(remaining);','         UpdateView();','     }',' ','     private void UpdateView()'].join('\n')}
})
const calls=[],symbols=[],resolved=[]
const bench=process.env.CODEATLAS_SCROLL_BENCH
const lazy=bench==='git'
async function run(){
  await page.route('**/*',async route=>{
    const url=new URL(route.request().url())
    const path=url.pathname
    if(bench&&['/api/pull/file','/api/review/compare','/api/file'].includes(path))
      await new Promise(resolve=>setTimeout(resolve,120))
    if(path==='/api/pull/file')return route.fulfill({json:files.find(f=>f.path===url.searchParams.get('path'))})
    if(path==='/')return route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8">'+
      ['ui','reviews','diff','smart-diff','file-history'].map(s=>'<link rel="stylesheet" href="/'+s+'.css">').join('')+
      '<dialog id="reviews"></dialog>'})
    if(path==='/api/reviews')return route.fulfill({json:{repositories:[repo],origin:repo,smartDiff:true}})
    if(path==='/api/pulls')return route.fulfill({json:{repository:repo,source:lazy?'git':'github',accountId:'me',list:{items,total:items.length,authors:[]}}})
    if(path==='/api/pull'){
      const pull=items.find(r=>r.number===Number(url.searchParams.get('number')))
      return route.fulfill({json:{pull,base:'develop',head:'feature/reward-timer',headSha:'b'.repeat(40),
        files:lazy?files.map(f=>({...f,patch:undefined})):files,
        canComment:true,reviewer:'Mia',accountId:'me',body:'',comments:[]}})
    }
    if(path==='/api/status')return route.fulfill({json:{ready:true,sha:'b'.repeat(40),stats:{serverId:'fixture'}}})
    if(path==='/api/pull/history'){
      const name=url.searchParams.get('path')
      return route.fulfill({json:{tip:'b'.repeat(40),branch:'develop',more:false,items:[
        {key:name,sha:'b'.repeat(40),path:name,author:'Mia',date:'2026-12-18',status:'modified',message:'Update timer'}
      ]}})
    }
    if(path==='/api/file-history/diff'){
      const file=files.find(f=>f.path===url.searchParams.get('to'))
      return route.fulfill({json:{file,before:'a'.repeat(40),after:'b'.repeat(40)}})
    }
    if(path==='/api/symbol/5'){
      resolved.push(url.searchParams.get('sha'))
      return route.fulfill({json:{signature:'Refresh(int remaining)',declaration:{file:files[58].path,line:17,column:9},
        usages:[],implementations:[],calls:[]}})
    }
    if(path==='/api/file'){
      const name=url.searchParams.get('path')
      symbols.push(name)
      const lines=Array(22).fill(''),tokens=Array.from(lines,()=>[])
      lines[14]='    public void Refresh(int remaining)'
      tokens[14]=[{start:16,length:7,style:'method',id:5}]
      return route.fulfill({json:{path:name,lines,tokens}})
    }
    if(path==='/api/review/compare'){
      const name=url.searchParams.get('path')
      calls.push(name)
      const index=files.findIndex(f=>f.path===name)
      const after=[...Array(14).fill(''),...files[index].patch.split('\n').slice(1).filter(s=>!s.startsWith('-')).map(s=>s.slice(1))]
      const member={name:(names[index]||'Timer')+'.Refresh(int)',kind:'modified',oldStart:15,oldEnd:19,newStart:15,newEnd:20}
      return route.fulfill({json:{path:name,afterSha:'b'.repeat(40),oldLength:21,after,
        removed:['        if (remaining < 0) return;'],blocks:[{oldStart:17,newStart:17,oldCount:1,newCount:2}],
        analysis:{parsed:true,members:[member],blockKinds:['modified']},cache:'hit'}})
    }
    if(path!=='/vendor/markdown.js'&&!/^\/[\w.-]+$/.test(path))return route.abort()
    return route.fulfill({path:resolve('wwwroot',path.slice(1))})
  })
  async function open(){
    await page.goto('http://localhost/')
    await page.evaluate(async()=>{
      const {createReviews}=await import('/reviews.js')
      const esc=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
      const icon=(name,cls='')=>'<svg class="'+cls+'"><use href="/icons.svg#'+name+'"/></svg>'
      const getStatus=()=>({sha:'a'.repeat(40),stats:{name:'Starfall',serverId:'fixture'}})
      await createReviews({esc,icon,getStatus}).open()
    })
    await loc('.rd-header').first().waitFor()
  }
  async function check(i){
    await loc('[data-rvfile="'+i+'"].rv-current').waitFor({state:'attached'})
    await slot(i).locator('.rd-header').waitFor()
    assert.equal(new URLSearchParams(new URL(page.url()).hash.slice(1)).get('diff'),files[i].path)
    assert.equal(await loc('[data-rvfile].rv-current').count(),1)
  }
  await open()
  assert.equal(await control('queue').getAttribute('aria-expanded'),'true')
  await loc('[data-row="1"]').click()
  await loc('.rv-number').filter({hasText:'18253'}).waitFor()
  await check(0)
  assert((await loc('.rv-side').boundingBox()).width<85)
  assert.equal(await loc('.rv-slot').count(),files.length)
  await slot(1).locator('.sd-scope').waitFor()
  await slot(1).locator('.rd-symbol').waitFor()
  if(bench){
    const {measureScroll}=await import('./review-scroll.mjs')
    await measureScroll(port,bench)
    assert.deepEqual(errors,[])
    return
  }
  await loc('[data-row="1"]').focus()
  await page.keyboard.press('Tab')
  assert(await control('skip').evaluate(el=>document.activeElement===el))
  await page.keyboard.press('Enter')
  assert(await slot(0).locator('.rd-scroll').evaluate(el=>document.activeElement===el))
  await file(2).focus()
  await page.keyboard.press('ArrowUp')
  assert(await file(1).evaluate(el=>document.activeElement===el))
  await page.keyboard.press('v')
  assert.match(await loc('.rv-announcement').textContent(),/RewardService.cs marked viewed/)
  await page.keyboard.press('v')
  await check(0)
  await page.keyboard.press('F6')
  await page.keyboard.press('Control+f')
  assert(await slot(0).locator('input:focus').count())
  await page.keyboard.press('Escape')
  await check(0)
  const full=i=>slot(i).locator('.sd-full')
  await full(0).click()
  assert.equal(await full(0).textContent(),'Full file')
  assert.equal(await slot(0).locator('.sd-extra').count(),14)
  assert.equal(await slot(0).locator('.sd-gap-bar:visible,.rd-hunk:visible').count(),0)
  assert.equal(await slot(1).locator('.sd-extra').count(),0)
  await check(0)
  await full(0).click()
  assert.equal(await slot(0).locator('.sd-extra').count(),0)
  await port.evaluate(el=>el.scrollTop=0)
  assert(await loc('.rd-header').count()<10)
  assert(calls.length<15)
  assert(symbols.length<12)
  if(process.env.CODEATLAS_SMART_PREVIEW)await page.screenshot({path:'.atlas/review-stream.png'})
  await control('queue').click()
  assert(await loc('#rv-query').isVisible())
  await page.setViewportSize({width:1240,height:800})
  await slot(0).locator('.rd-split-button').click()
  assert.equal(await control('queue').getAttribute('aria-expanded'),'false')
  await slot(0).locator('.rd-split-button').click()
  assert.equal(await control('queue').getAttribute('aria-expanded'),'true')
  await page.setViewportSize({width:1450,height:900})
  await control('queue').click()
  await port.hover()
  const delta=await slot(1).evaluate(el=>el.offsetTop+16)
  await page.mouse.wheel(0,delta)
  await check(1)
  // The next off-screen file should have analysis ready before it enters
  // the viewport, without loading the entire list of 120 changes.
  const beyond=await port.evaluate(el=>Number([...el.children].find(s=>s.offsetTop>=el.scrollTop+el.clientHeight).dataset.slot))
  await slot(beyond).locator('.sd-scope').waitFor({state:'attached'})
  await slot(beyond).locator('.rd-symbol').waitFor({state:'attached'})
  assert(await loc('.rd-header').count()<18)
  assert(calls.length<20&&symbols.length<20)
  await page.keyboard.press('j')
  await check(2)
  await slot(2).locator('.rd-symbol').click({modifiers:['Control']})
  await check(58)
  await slot(58).locator('.rd-add.rd-selected').waitFor()
  assert.deepEqual(resolved,['b'.repeat(40)])
  assert.equal(new URLSearchParams(new URL(page.url()).hash.slice(1)).get('diffLine'),'17')
  await slot(58).locator('.rd-symbol').click()
  await loc('[data-symbol-action=definition]').click()
  await slot(58).locator('.rd-add.rd-selected').waitFor()
  assert.equal(resolved.length,2)
  await slot(58).locator('.sd-scope').waitFor()
  await page.waitForTimeout(200)
  await check(58)
  assert.equal(await slot(0).locator('.rd-header').count(),0)
  assert(Math.abs(await slot(58).evaluate(el=>el.offsetTop-el.parentElement.scrollTop))<4)
  await loc('[data-layout=list]').click()
  await check(58)
  await control('viewed').click()
  await control('hide-viewed').click()
  await check(59)
  assert.equal(await slot(58).count(),0)
  await control('hide-viewed').click()
  await check(59)
  await file(119).click()
  await check(119)
  await file(1).click()
  await check(1)
  await loc('#rv-findfile').fill('RewardView')
  await check(2)
  assert.equal(await loc('.rv-slot').count(),1)
  assert.equal(await loc('.rv-counter').textContent(),'1 / 1 matching')
  await control('unread').click()
  await control('unread-all').waitFor()
  await check(2)
  await slot(2).locator('.rd-symbol').click({modifiers:['Control']})
  await check(58)
  assert.equal(await loc('#rv-findfile').inputValue(),'RewardView')
  assert.match(await loc('.rv-filterbar').textContent(),/outside filter/)
  assert.match(await control('copy').textContent(),/L17/)
  await control('trail-back').click()
  await check(2)
  await slot(2).locator('.rd-selected').waitFor()
  assert.match(await control('copy').textContent(),/L15/)
  assert.equal(await loc('.rv-slot').count(),1)
  await page.keyboard.press('Alt+ArrowRight')
  await check(58)
  await page.keyboard.press('Alt+ArrowLeft')
  await check(2)
  await loc('#rv-findfile').fill('missing-file')
  assert.equal(await loc('.rv-counter').textContent(),'0 of 120 files')
  await control('clear-filters').click()
  await file(2).click()
  await check(2)
  await file(1).click()
  await check(1)
  await slot(1).locator('.rd-comment-action').click()
  await slot(1).locator('.rd-input').fill('Pending draft')
  await slot(1).locator('.rd-history').click()
  await loc('#file-history .rd-file-path').waitFor()
  assert.equal(await loc('#file-history .rd-file-path').textContent(),files[1].path)
  await page.keyboard.press('Escape')
  await loc('#file-history').waitFor({state:'hidden'})
  await check(1)
  assert.equal(await slot(1).locator('.rd-input').inputValue(),'Pending draft')
  await full(1).click()
  assert.equal(await slot(1).locator('.rd-input').inputValue(),'Pending draft')
  await full(1).click()
  // Let the collapse and its ResizeObserver adjustment finish before a
  // single drag to the bottom. Do not scroll again to force the result.
  await slot(1).locator('.sd-full[aria-expanded=false]').waitFor()
  await port.evaluate(async el=>{
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))
    el.scrollTop=el.scrollHeight
  })
  await check(119)
  assert.equal(await slot(1).locator('.rd-input').inputValue(),'Pending draft')
  await file(1).click()
  await check(1)
  assert.equal(await slot(1).locator('.rd-input').inputValue(),'Pending draft')
  await slot(1).locator('.rd-cancel').click()
  await file(0).click()
  await check(0)
  await slot(0).locator('.rd-split-button').click()
  await slot(1).locator('.rd-split').waitFor()
  await full(0).click()
  assert.equal(await slot(0).locator('.sd-gap .rd-pair').count(),14)
  const insertion=await slot(0).locator('.rd-only-add .rd-right').boundingBox()
  const current=await slot(0).locator('.rd-column-labels span').last().boundingBox()
  assert(Math.abs(insertion.x-current.x)<1 && Math.abs(insertion.width-current.width)<1)
  if(process.env.CODEATLAS_SMART_PREVIEW)await page.screenshot({path:'.atlas/full-stream.png'})
  await file(58).click()
  await check(58)
  await slot(0).locator('.rd-header').waitFor({state:'detached'})
  await file(0).click()
  await slot(0).locator('.sd-full[aria-expanded=true]').waitFor()
  assert.equal(await slot(0).locator('.sd-gap .rd-pair').count(),14)
  await full(0).click()
  await slot(0).locator('.rd-file-toggle').click()
  assert(await slot(0).locator('.rd-reveal-file').isVisible())
  await loc('[data-flow=single]').click()
  await loc('.rv-diff.rd-host .rd-header').waitFor()
  assert.equal(await loc('.rv-slot').count(),0)
  await loc('.sd-full[aria-expanded=true]').waitFor()
  assert.equal(await loc('.rd-right .rd-row:visible').count(),22)
  assert.equal(await loc('.rd-file-path').textContent(),files[0].path)
  await page.setViewportSize({width:1450,height:550})
  await loc('.rd-scroll').evaluate(el=>el.scrollTop=el.scrollHeight)
  assert((await loc('.rd-scroll').evaluate(el=>el.scrollTop))>0)
  await page.mouse.wheel(0,1200)
  assert.equal(await loc('.rd-header').count(),1)
  assert.equal(await file(0).getAttribute('aria-current'),'true')
  await file(4).click()
  await loc('.sd-full[aria-expanded=true]').waitFor()
  assert.equal(await loc('.rd-file-path').textContent(),files[4].path)
  assert.equal(await loc('.rd-right .rd-row:visible').count(),22)
  await loc('.rd-symbol').click({modifiers:['Control']})
  await loc('.rd-right .rd-add.rd-selected').waitFor()
  assert.equal(await loc('.rd-file-path').textContent(),files[58].path)
  assert.equal(await loc('.rd-header').count(),1)
  await page.setViewportSize({width:1450,height:900})
  await open()
  assert.equal(await loc('[data-flow=single]').getAttribute('aria-pressed'),'true')
  await loc('.sd-full[aria-expanded=true]').waitFor()
  await loc('[data-flow=all]').click()
  await port.waitFor()
  await loc('.rv-active-file .sd-full[aria-expanded=false]').waitFor()
  await page.setViewportSize({width:900,height:650})
  await control('toggle-files').click()
  await file(3).click()
  await page.waitForTimeout(450)
  await check(3)
  assert(!await loc('.rv-files').isVisible())
  assert.deepEqual(errors,[])
  console.log('PASS continuous PR review, queue rail, bidirectional navigation, bounded loading, filters, drafts, split, persistence and narrow overlay')
}
try{
  await run()
}catch(e){
  console.log(errors,await page.evaluate(()=>[location.hash,document.querySelector('.rv-stream')?.scrollTop,
    document.querySelector('.rv-active-file')?.dataset.slot,document.querySelector('.rv-notice')?.textContent]))
  await page.screenshot({path:'.atlas/review-stream-error.png'})
  throw e
}finally{await browser.close()}
