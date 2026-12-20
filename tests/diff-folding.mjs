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
      '<link rel="stylesheet" href="/diff.css"><link rel="stylesheet" href="/smart-diff.css"><div class="rv-diff"></div>'})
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
  await checkPairing(page)
  await checkSplitColumns(page)
  await checkLocations(page)
  await checkFilteredReview(page)
  await checkJoinedContext(page)
  await checkLargeFile(page)
  assert.deepEqual(external,[])
  assert.deepEqual(errors,[])
  console.log('PASS: folding, split view, keyboard navigation, Markdown comments, drafts, scroll and deep links')
}finally{await browser.close()}

async function checkLargeFile(page){
  await page.evaluate(()=>{
    const file={path:'Long.txt',patch:'@@ -2001 +2001 @@\n-previous\n+updated'}
    const after=Array.from({length:5000},(_,i)=>'Line '+(i+1))
    after[2000]='updated'
    window.render({file,navigation:null,comments:[],comparison:{path:file.path,sha:'a',current:()=>true,
      load:async()=>({path:file.path,afterSha:'a',oldLength:5000,after,removed:['previous'],
        blocks:[{oldStart:2001,newStart:2001,oldCount:1,newCount:1}]})}})
  })
  const scroll=page.locator('.rd-scroll')
  const full=page.locator('.sd-full')
  await full.click()
  await page.getByText('Line 2000',{exact:true}).waitFor()
  assert((await page.locator('.sd-extra').count())<1000)
  await scroll.evaluate(el=>el.scrollTop=el.scrollHeight)
  await page.getByText('Line 5000',{exact:true}).waitFor()
  await page.locator('.rd-split-button').click()
  await scroll.evaluate(el=>el.scrollTop=0)
  await page.locator('.rd-right').getByText('Line 1',{exact:true}).waitFor()
  await full.click()
  assert.equal(await page.locator('.sd-chunk,.sd-extra').count(),0)
  assert.equal(await page.locator('.sd-gap-bar').count(),2)
}

async function checkJoinedContext(page){
  await page.evaluate(async()=>{
    const {hasReviewLine}=await import('/diff-model.js')
    const file={path:'Two.txt',patch:'@@ -1,2 +1,3 @@\n one\n+two\n three\n@@ -6,2 +7,2 @@\n-seven!\n+seven\n eight'}
    const data={path:file.path,afterSha:'a',oldLength:7,
      after:['one','two','three','four','five','six','seven','eight'],removed:['seven!'],
      blocks:[{oldStart:2,newStart:2,oldCount:0,newCount:1},{oldStart:6,newStart:7,oldCount:1,newCount:1}]}
    if(hasReviewLine(file,6)||!hasReviewLine(file,7)||!hasReviewLine(file,8))throw Error('Invalid declaration coordinates')
    window.render({file,navigation:null,comments:[{id:1,line:7,side:'RIGHT',body:'Example'}],
      comparison:{path:file.path,sha:'a',current:()=>true,load:async()=>data}})
  })
  const headers=page.locator('button.rd-hunk:visible')
  await page.locator('.sd-gap-bar button').click()
  assert.equal(await headers.count(),1)
  assert.equal(await headers.first().textContent(),'@@ -1,7 +1,8 @@')
  assert.equal(await page.locator('.sd-gap-bar').count(),0)
  await headers.first().click()
  assert.equal(await page.locator('.rd-row:visible,.rd-comment:visible').count(),0)
  assert.match(await headers.first().getAttribute('data-fold-label'),/1 comment/)
  await page.evaluate(()=>window.diff.focusLine(7,'RIGHT'))
  assert.equal(await page.locator('.rd-row:visible').count(),9)
  await page.locator('.rd-split-button').click()
  assert.equal(await headers.count(),1)
  await page.locator('.sd-fold-context').click()
  assert.equal(await headers.count(),2)
  assert.equal(await page.locator('.sd-extra').count(),0)
  await headers.last().click()
  await page.locator('.sd-full').click()
  assert.equal(await page.locator('.rd-right .rd-row:visible').count(),8)
  await page.locator('.sd-full').click()
  assert.equal(await page.locator('.rd-hunk-body[hidden]').count(),1)
}

async function checkFilteredReview(page){
  await page.evaluate(()=>{
    const file={path:'Example.cs',patch:'@@ -1,3 +1,3 @@\n-// before\n+// after\n class A {\n-int i;\n+  int i;'}
    const data={path:file.path,afterSha:'a',after:['// after','class A {','  int i;','}'],oldLength:4,
      removed:['// before','int i;'],blocks:[1,3].map(n=>({oldStart:n,newStart:n,oldCount:1,newCount:1})),
      analysis:{parsed:true,members:[],blockKinds:['comments','format']}}
    window.renderFiltered=(stale=false)=>window.render({file,navigation:null,
      comparison:{path:file.path,sha:'a',current:()=>true,load:async()=>stale?{...data,removed:['// stale','int i;']}:data},
      comments:[{id:8,line:1,side:'LEFT',body:'Keep this comment'}]})
    window.renderFiltered()
  })
  const buttons=page.locator('.sd-filter')
  await buttons.last().click()
  await page.locator('.rd-add-comment[aria-label="Add comment on new line 3"]').click({force:true})
  await page.locator('.rd-input').fill('Pending review')
  await buttons.first().click()
  assert.equal(await page.locator('.sd-hidden').count(),0)
  await page.locator('.rd-split-button').click()
  assert(await page.locator('.rd-left .rd-comment').isVisible())
  assert.equal(await page.locator('.rd-right .rd-input').inputValue(),'Pending review')
  await page.evaluate(()=>window.diff.updateComments([]))
  assert.equal(await page.locator('.sd-hidden').count(),1)
  await page.evaluate(()=>window.diff.updateComments([{id:9,line:1,side:'RIGHT',body:'New review'}]))
  assert.equal(await page.locator('.sd-hidden').count(),0)
  assert(await page.locator('.rd-right .rd-comment').isVisible())
  await page.locator('.sd-gap-bar button').first().click()
  assert.equal(await page.locator('.sd-extra .rd-add-comment').count(),0)
  await page.locator('.sd-extra .rd-code').click()
  assert(await page.locator('.rd-comment-action').isDisabled())
  await page.locator('.sd-fold-context').click()
  assert(await page.locator('.rd-comment-action').isEnabled())
  await page.evaluate(()=>window.renderFiltered(true))
  await page.locator('.sd-status').filter({hasText:'context unavailable'}).waitFor()
  assert.equal(await buttons.count(),0)
  assert.equal(await page.locator('.rd-add:visible').count(),2)
}

async function checkPairing(page){
  await page.evaluate(()=>{
    const lines=['Trace();','if (now <= expiry) return;', 'Save(Next(2));']
    const patch=['@@ -1,2 +1,3 @@','-if (now < expiry) return;', '-Save(Old(1));',...lines.map(line=>'+'+line)].join('\n')
    window.render({file:{path:'Clock.cs',patch},comments:[{id:5,line:3,side:'RIGHT',body:'Check value'}],
      navigation:{
        load:()=>new Promise(resolve=>{window.readySymbols=()=>resolve({lines,
          tokens:[[],[],[{id:72,start:5,length:4,style:'method'},{start:10,length:1,style:'num'}]]})}),
        activate:({id,line,column,action})=>{window.clicked={id,line,column,action}}
      }
    })
  })
  assert.deepEqual(await page.locator('.rd-remove .rd-inline').allTextContents(),['<','Old','1'])
  assert.deepEqual(await page.locator('.rd-add .rd-inline').allTextContents(),['<=','Next','2'])
  await page.evaluate(()=>window.readySymbols())
  const changed=page.locator('.rd-symbol .rd-inline')
  assert.equal(await changed.textContent(),'Next')
  await changed.click()
  assert.deepEqual(await page.evaluate(()=>window.clicked),{id:72,line:3,column:6,action:'menu'})
  await page.locator('.rd-split-button').click()
  const pairs=page.locator('.rd-pair:not(.rd-column-labels)')
  assert.equal(await pairs.count(),3)
  assert.deepEqual(await pairs.first().locator('.rd-code').allTextContents(),['Trace();'])
  assert.deepEqual(await pairs.nth(1).locator('.rd-code').allTextContents(),['if (now < expiry) return;', 'if (now <= expiry) return;'])
  assert.deepEqual(await pairs.last().locator('.rd-code').allTextContents(),['Save(Old(1));','Save(Next(2));'])
  assert.equal(await pairs.last().locator('.rd-right .rd-comment-body p').textContent(),'Check value')
  assert.equal(await pairs.last().locator('.rd-code .num .rd-inline').textContent(),'2')
  await page.locator('.rd-split-button').click()
  assert.equal(await changed.count(),1)
}

async function checkSplitColumns(page){
  const show=async (patch,status='modified')=>{
    await page.evaluate(({patch,status})=>window.render({
      file:{path:'Login.cs',patch,status},comments:[],navigation:null,
      viewMode:{state:{split:true,splitWrap:true},save(){}}
    }),{patch,status})
  }
  const check=async (side,numbers)=>{
    const column=side==='left'?0:1
    const label=page.locator('.rd-column-labels span').nth(column)
    assert.equal(await label.textContent(),column?'Current':'Previous')
    const header=await label.boundingBox()
    const slots=page.locator('.rd-'+side)
    assert.deepEqual(await slots.locator('.rd-number:visible').allTextContents(),numbers.map(String))
    for(const box of await slots.evaluateAll(nodes=>nodes.map(n=>n.getBoundingClientRect().toJSON()))){
      assert(Math.abs(box.x-header.x)<1 && Math.abs(box.width-header.width)<1,
        side+' lines must stay under their own header')
    }
  }
  // Standalone insertion and a block deletion. Each column has its own
  // contiguous line numbers, even when a long line wraps or a note is open.
  await show(['@@ -10,2 +10,3 @@',' Before();','+Container.BindInterfacesTo<ExtraEventSender>().AsSingle();',' After();',
    '@@ -175,4 +176,2 @@',' Start();','-Old();','-Remove();',' End();'].join('\n'))
  await check('left',[10,11,175,176,177,178])
  await check('right',[10,11,12,176,177])
  await page.locator('.rd-add .rd-code').click()
  await page.locator('.rd-comment-action').click()
  assert(await page.locator('.rd-right .rd-input').isVisible())
  await page.locator('.rd-cancel').click()
  await page.locator('.rd-remove .rd-code').first().click()
  await page.locator('.rd-comment-action').click()
  assert(await page.locator('.rd-left .rd-input').isVisible())
  await page.locator('.rd-cancel').click()
  await page.locator('.rd-view[title="Wrap long lines"]').click()
  await check('left',[10,11,175,176,177,178])
  await check('right',[10,11,12,176,177])
  for(const [status,patch,side] of [['added','@@ -0,0 +1 @@\n+New();','right'],['removed','@@ -1 +0,0 @@\n-Old();','left']]){
    await show(patch,status)
    const box=await page.locator('.rd-'+side).boundingBox()
    const lines=await page.locator('.rd-lines').boundingBox()
    assert(Math.abs(box.width-lines.width)<1)
    assert.equal(await page.locator('.rd-column-labels').textContent(),side==='right'?'Added · Current':'Removed · Previous')
  }
}

async function checkLocations(page){
  await page.evaluate(async()=>{
    Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.copied=text}}})
    const {githubDiffLinks}=await import('/line-menu.js')
    const link=(repo,range)=>'https://github.com/'+repo+'/blob/'+'b'.repeat(40)+'/Foo%20Bar/First%23Test.cs'+range
    const body='<details open><summary>Additional Locations</summary>\n\n'+
      '[Inside]('+link('Example/App','#L7')+') [Outside]('+link('Other/App','#L7')+')\n\n</details>'
    const file={path:'New/Name.cs',previousPath:'Old/Name.cs',patch:'@@ -5,2 +9,2 @@\n-old\n+new\n same'}
    const githubLink=await githubDiffLinks('Example/App',{parent:'a'.repeat(40),sha:'b'.repeat(40)},file)
    window.render({file,githubLink,
      comments:[{id:1,line:9,body}],navigation:null,locations:{repo:'example/app',open:hit=>window.hit=hit}})
  })
  await page.locator('button.rc-location').click()
  assert.deepEqual(await page.evaluate(()=>window.hit),{file:'Foo Bar/First#Test.cs',line:7,endLine:7,commit:'b'.repeat(40)})
  assert.equal(await page.locator('a.rc-location').textContent(),'Outside')
  async function copy(selector,expected,action='.copy-location'){
    await page.locator(selector).click({button:'right'})
    await page.locator('.rv-symbols '+action).click()
    assert.equal(await page.evaluate(()=>window.copied),expected)
  }
  await copy('.rd-remove .rd-code','Old/Name.cs:5')
  await copy('.rd-add .rd-code','New/Name.cs:9')
  await copy('.rd-context .rd-number:first-child','Old/Name.cs:6')
  await page.locator('.rd-split-button').click()
  await copy('.rd-left .rd-context .rd-code','Old/Name.cs:6')
  await copy('.rd-right .rd-context .rd-code','New/Name.cs:10')
  await copy('.rd-left .rd-context .rd-code','https://github.com/Example/App/blob/'+'a'.repeat(40)+'/Old/Name.cs#L6','.copy-github')
  await copy('.rd-right .rd-context .rd-code','https://github.com/Example/App/blob/'+'b'.repeat(40)+'/New/Name.cs#L10','.copy-github')
  for(const [side,first,sha,range] of [['left','remove','a','Old/Name.cs#L5-L6'],['right','add','b','New/Name.cs#L9-L10']]){
    await page.evaluate(([side,first])=>{
      const cell=kind=>document.querySelector('.rd-'+side+' .rd-'+kind+' .rd-code')
      const start=cell(first), end=cell('context')
      getSelection().setBaseAndExtent(end,end.childNodes.length,start,0)
    },[side,first])
    await page.locator('.rd-'+side+' .rd-context .rd-code').click({button:'right',position:{x:9,y:10}})
    await page.locator('.rv-symbols .copy-github').click()
    assert.equal(await page.evaluate(()=>window.copied),'https://github.com/Example/App/blob/'+sha.repeat(40)+'/'+range)
  }
  const encoded=await page.evaluate(async()=>{
    const {githubFileLink}=await import('/line-menu.js')
    return githubFileLink('Example/App','a'.repeat(40),'Assets/Ёж #1/100%.cs',42)
  })
  assert.equal(encoded,'https://github.com/Example/App/blob/'+'a'.repeat(40)+'/Assets/%D0%81%D0%B6%20%231/100%25.cs#L42')
}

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
