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
  const errors=[],external=[]
  page.on('pageerror',e=>errors.push(e.message))
  await page.route('**/*',route=>{
    if(new URL(route.request().url()).origin!=='http://localhost'){
      external.push(route.request().resourceType())
      return route.abort()
    }
    const path=new URL(route.request().url()).pathname
    if(path==='/')return route.fulfill({contentType:'text/html',body:
      '<!doctype html><link rel="stylesheet" href="/ui.css"><link rel="stylesheet" href="/reviews.css">'+
      '<link rel="stylesheet" href="/diff.css"><div class="rv-diff"></div>'})
    if(path!=='/vendor/markdown.js'&&!/^\/[\w.-]+$/.test(path))return route.abort()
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
  await checkReviewMarkdown(page)
  assert.deepEqual(external,[])
  assert.deepEqual(errors,[])
  console.log('PASS: folding, split view, keyboard navigation, Markdown comments, drafts, scroll and deep links')
}finally{await browser.close()}

async function checkReviewMarkdown(page){
  const sha='abcdef0123'.repeat(4)
  const location='Assets/Features/Rewards/Runtime/Processors/RewardRegistrationProcessor.cs#L56-L60'
  const path='https://github.com/example/demo/blob/'+sha+'/'+location
  const action=(route,label)=>'<a href="https://cursor.com/'+route+'?link=sample"><picture>'+
    '<source srcset="https://example.org/dark.png"><img alt="'+label+'" src="https://example.org/light.png"></picture></a>'
  const report=[
    '### Reset skipped after claiming a reward','','**High Severity**','',
    '<!-- DESCRIPTION START -->',
    '`ClaimReward` sets `_isClaiming` and skips `OnStateChanged` during the claim. The event fires before the await resumes. Clearing the flag in `finally` does not call `ResetRewards` again, so expired rewards stay in place.',
    '<!-- DESCRIPTION END -->','','<!-- BUGBOT_BUG_ID: sample -->','',
    '<!-- LOCATIONS START',location,'LOCATIONS END -->',
    '<details>','<summary>Additional Locations (1)</summary>','','- [`'+location+'`]('+path+')','','</details>','',
    '<div>'+action('open','Fix in Cursor')+'&nbsp;'+action('agents','Fix in Web')+'</div>','',
    '<sup>Reviewed by [Cursor Bugbot](https://cursor.com/bugbot) for commit '+sha+
      '. Configure [here](https://www.cursor.com/dashboard/bugbot).</sup>'
  ].join('\n')
  const pasted=report.replace(/([<*(&]|^-)/gm,'\\$1').replace(/\n/g,'\\\n')
    .replace(/https:\/\/[^"\s)]+/g,'[$&]($&)')
  const card=page.locator('.rd-comment').first()
  const body=card.locator('.rd-comment-body')
  await page.setViewportSize({width:1040,height:820})
  for(const text of [report,pasted]){
    await page.evaluate(body=>window.render({comments:[
      {id:1,line:1,side:'RIGHT',author:'cursor[bot]',date:'2026-12-14',url:'https://github.com/example/demo/pull/1',body},
      {id:2,inReplyToId:1,author:'Reviewer',body:'**Example**\n\n```cs\n<!-- literal -->\n```\n\n<div class="extra" data-id="1"><a href="https://example.org/">More</a></div>'}
    ]}),text)
    assert.equal(await body.locator('h3').textContent(),'Reset skipped after claiming a reward')
    assert.equal(await body.locator('.rc-severity').getAttribute('data-level'),'high')
    assert.equal(await body.locator('p > code').count(),5)
    assert.doesNotMatch(await body.textContent(),/BUGBOT_BUG_ID|DESCRIPTION|LOCATIONS START|https:|<picture>/)
    assert.equal(await body.locator('img,source,picture').count(),0)
    assert.deepEqual(await body.locator('.rc-action').allTextContents(),['Fix in Cursor','Fix in Web'])
    assert.equal(await body.locator('.rc-action').first().getAttribute('href'),'https://cursor.com/open?link=sample')
    assert.equal(await body.locator('sup code').getAttribute('title'),sha)
    assert.equal(await body.locator('sup a').count(),2)
    const link=body.locator('details a')
    assert(!await link.isVisible())
    await body.locator('summary').click()
    assert(await link.isVisible())
    assert.equal(await link.getAttribute('href'),path)
    assert.equal(await link.getAttribute('rel'),'noopener noreferrer')
    const reply=page.locator('.rd-comment-reply .rd-comment-body')
    assert.equal(await reply.locator('strong').textContent(),'Example')
    assert.equal(await reply.locator('pre code').textContent(),'<!-- literal -->\n')
    assert.equal(await reply.locator('a,.extra,[data-id]').count(),0)
    if(process.env.CODEATLAS_CARD_PREVIEW)await card.screenshot({path:'.atlas/review-comment.png'})
  }
  await page.locator('.rd-split-button').click()
  await body.locator('summary').click()
  assert(await body.evaluate(el=>el.scrollWidth<=el.clientWidth))
}
