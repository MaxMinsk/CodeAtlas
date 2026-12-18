// Optional browser test. Use the Playwright setup from tests/review-switch.mjs.
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {resolve} from 'node:path'

const {chromium}=createRequire(resolve('.atlas/browser/package.json'))('playwright-core')
const browser=await chromium.launch({
  executablePath:process.env.CODEATLAS_CHROMIUM||process.env['ProgramFiles(x86)']+'/Microsoft/Edge/Application/msedge.exe',
  headless:true,args:['--disable-background-networking']
})
try {
  const page=await browser.newPage({viewport:{width:1024,height:480}})
  page.setDefaultTimeout(4000)
  const errors=[]
  page.on('pageerror',e=>errors.push(e.message))
  await page.route('**/*',route=>{
    const path=new URL(route.request().url()).pathname
    if(path==='/')return route.fulfill({contentType:'text/html',body:
      '<!doctype html><link rel="stylesheet" href="/ui.css"><link rel="stylesheet" href="/reviews.css">'+
      '<link rel="stylesheet" href="/diff.css"><div class="rv-diff"></div>'})
    if(!/^\/[\w.-]+$/.test(path))return route.abort()
    return route.fulfill({path:resolve('wwwroot',path.slice(1))})
  })
  await page.goto('http://localhost/')
  await page.evaluate(async()=>{
    const {renderDiff}=await import('/diff.js')
    const patch=['@@ -1 +1 @@','-old','+One','@@ -10 +10 @@','-old','+Two',
      '@@ -20,0 +20,50 @@',...Array(50).fill('+Three')].join('\n')
    const lines=Array(69).fill('Three')
    lines[0]='One'
    lines[9]='Two'
    const tokens=lines.map((text,id)=>[{start:0,length:text.length,id}])
    window.render=options=>window.diff=renderDiff(document.querySelector('.rv-diff'),{
      file:{path:'Example.cs',patch},comments:[{id:1,line:10,side:'RIGHT',author:'Tester',body:'Example'}],
      canComment:true,onComment:()=>{},navigation:{load:async()=>({lines,tokens})},...options
    })
    window.render()
  })
  const fold=page.locator('.rd-file-toggle'),hunks=page.locator('button.rd-hunk')
  const scroll=page.locator('.rd-scroll')
  assert.equal(await hunks.count(),3)
  await hunks.nth(1).click()
  assert(!await page.locator('.rd-comment').isVisible())
  assert.match(await hunks.nth(1).getAttribute('data-fold-label'),/1 comment/)
  await page.locator('.rd-symbol').first().press('ArrowRight')
  assert.equal(await page.evaluate(()=>document.activeElement.textContent),'Three')
  await page.locator('.rd-split-button').click()
  assert.equal(await page.locator('.rd-hunk-body[hidden]').count(),1)
  assert.equal(await page.locator('.rd-pair:visible').count(),52)
  await scroll.evaluate(el=>el.scrollTop=210)
  await fold.click()
  assert(!await scroll.isVisible())
  assert.match(await page.locator('.rd-reveal-file').textContent(),/1 comment/)
  assert.deepEqual(await page.evaluate(()=>window.diff.folds()),{file:true,hunks:[1]})
  await page.locator('.rd-reveal-file').click()
  assert.equal(await scroll.evaluate(el=>el.scrollTop),210)
  await fold.click()
  await page.evaluate(()=>window.diff.revealComment({id:1}))
  assert(await page.locator('.rd-comment').isVisible())
  await page.locator('.rd-comment-action').click()
  await page.locator('.rd-input').fill('Pending comment')
  await hunks.nth(1).click()
  await fold.click()
  assert(await page.locator('.rd-input').isVisible())
  assert.equal(await page.locator('.rd-input').inputValue(),'Pending comment')
  await page.locator('.rd-cancel').click()
  await page.evaluate(()=>window.render({folds:{file:true,hunks:[0,1]},focusLine:10}))
  assert.deepEqual(await page.evaluate(()=>window.diff.folds()),{file:false,hunks:[0]})
  assert(await page.locator('.rd-selected').isVisible())
  await page.setViewportSize({width:365,height:550})
  await page.evaluate(()=>window.render({file:{path:'Change.cs',patch:'@@ -1 +1 @@\n-old\n+One'}}))
  assert.equal(await hunks.count(),0)
  await fold.press('Enter')
  assert(await page.locator('.rd-reveal-file').isVisible())
  await fold.press('Space')
  assert(await scroll.isVisible())
  assert.deepEqual(errors,[])
  console.log('PASS: folding, split view, keyboard navigation, comments, drafts, scroll and deep links')
}finally{await browser.close()}
