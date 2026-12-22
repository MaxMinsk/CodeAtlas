// Optional browser test. Use the Playwright setup from tests/review-switch.mjs.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {launchBrowser} from './browser.mjs'
import {resolve} from 'node:path'
import {reviewFileLayout,reviewFileOrder,reviewFileTree} from '../wwwroot/review-files.js'

const unavailable=reviewFileLayout(()=>{throw Error('blocked')})
assert.equal(unavailable.mode,'tree')
assert.equal(unavailable.set('list'),false)
assert.equal(unavailable.mode,'list')

const changes=['Test/One.cs','Runtime/RewardTests.cs','Runtime/Reward.cs','Runtime/PlayTests/Data.txt',
  'MenuTest.cs','Contest.cs','More/Tests/Check.cs','App.cs'].map(path=>({path}))
assert.deepEqual(reviewFileOrder(changes),[2,5,7,0,1,3,4,6])
assert.deepEqual(reviewFileTree(changes,true).order,[2,3,1,5,7,0,6,4])
assert.deepEqual(reviewFileTree(changes).order,[0,3,1,2,6,4,5,7])
const browser=await launchBrowser()
try{
  const page=await browser.newPage({viewport:{width:1366,height:768}})
  page.setDefaultTimeout(4000)
  const errors=[]
  page.on('pageerror',e=>errors.push(e.message))
  const repo='Studio/Starfall'
  const pull={number:123,title:'Update event rewards',date:'2026-12-11',state:'open',author:'Mia Chen'}
  const paths=['README.md','Assets/Features/Events/Runtime/Rewards.cs','Assets/Features/Events/Tests/Rewards.cs',
    'Assets/Features/Events/Runtime/RewardView.cs','Assets/Shared/UI/Badge.cs','Docs/A & B/<reward>.md']
  const files=paths.map((path,i)=>({path,status:i===3?'added':'modified',additions:1,deletions:1,
    patch:'@@ -1 +1 @@\n-    var reward = 10;\n+    var reward = '+(11+i)+';'}))
  files[1].patch='@@ -1 +1,3 @@\n-    var reward = 10;\n+    var reward = 12;\n+    Apply(reward);\n+    Save(reward);'
  files[1].additions=3
  const oldCommit='c'.repeat(40)
  let requestedRevision
  const review={pull,body:'',base:'develop',head:'feature/rewards',headSha:'b'.repeat(40),files,
    canComment:true,reviewer:'Noah',accountId:'fixture',comments:[
      {path:paths[2],author:'Sofia',line:1,id:14,side:'RIGHT',body:'### Check the test\n\n**Medium Severity**\n\n<!-- note -->'},
      {path:'Other.cs',author:'Max',line:2,id:15,side:'RIGHT',body:'See **previous revision**.\n\n'+
        '<details open><summary>Additional Locations</summary>\n\n[Other](https://github.com/'+repo+'/blob/'+oldCommit+'/Other.cs#L2)\n\n</details>'}]}
  await page.route('**/*',route=>{
    const path=new URL(route.request().url()).pathname
    if(path==='/')return route.fulfill({contentType:'text/html',body:
      '<!doctype html><link rel="stylesheet" href="/ui.css"><link rel="stylesheet" href="/reviews.css">'+
      '<link rel="stylesheet" href="/diff.css"><dialog id="reviews"></dialog>'})
    if(path==='/api/reviews')return route.fulfill({json:{repositories:[repo],origin:repo}})
    if(path==='/api/pulls')return route.fulfill({json:{repository:repo,accountId:'fixture',source:'github',
      list:{items:[pull],total:1,authors:[pull.author]}}})
    if(path==='/api/pull')return route.fulfill({json:review})
    if(path==='/api/revision'){
      requestedRevision=new URL(route.request().url()).searchParams
      return route.fulfill({status:404,json:{error:'This commit is not listed in the pull request.'}})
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
      const getStatus=()=>({sha:'a'.repeat(40),stats:{name:'Starfall',serverId:'fixture',textOnly:true}})
      await createReviews({esc,icon,getStatus}).open()
    })
    await page.locator('.rd-header').first().waitFor()
  }
  const loc=s=>page.locator(s)
  const file=i=>loc('[data-rvfile="'+i+'"]')
  const layout=mode=>loc('[data-layout="'+mode+'"]')
  const active=async i=>assert.equal(await loc('.rd-file-path').textContent(),paths[i])
  await open()
  await loc('[data-flow=single]').click()
  await loc('.rv-diff.rd-host .rd-header').waitFor()
  assert.equal(await layout('tree').getAttribute('aria-pressed'),'true')
  await active(1)
  await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.copied=text}}}))
  const anchor=createHash('sha256').update(paths[1]).digest('hex')
  for(const [kind,side] of [['remove','L'],['add','R']]){
    await loc('.rd-'+kind+' .rd-code').first().click({button:'right'})
    await page.getByRole('button',{name:'Copy GitHub Link'}).click()
    assert.equal(await page.evaluate(()=>window.copied),'https://github.com/'+repo+'/pull/123/files#diff-'+anchor+side+'1')
  }
  const added=loc('.rd-add .rd-code')
  const start=await added.first().boundingBox(),end=await added.last().boundingBox()
  await page.mouse.move(start.x+18,start.y+9)
  await page.mouse.down()
  await page.mouse.move(end.x+85,end.y+9,{steps:10})
  await page.mouse.up()
  await added.nth(1).click({button:'right',position:{x:48,y:9}})
  assert.equal(await loc('.rv-symbols .copy-github .clip').textContent(),'R1-R3')
  await loc('.rv-symbols .copy-github').click()
  assert.equal(await page.evaluate(()=>window.copied),'https://github.com/'+repo+'/pull/123/files#diff-'+anchor+'R1-R3')
  await page.evaluate(()=>{
    const start=document.querySelector('.rd-remove .rd-code'),end=document.querySelector('.rd-add .rd-code')
    getSelection().setBaseAndExtent(start,0,end,end.childNodes.length)
  })
  await added.first().click({button:'right',position:{x:32,y:10}})
  await page.getByRole('button',{name:'Copy GitHub Link'}).click()
  assert.equal(await page.evaluate(()=>window.copied),'https://github.com/'+repo+'/pull/123/files#diff-'+anchor+'L1-R1')
  await loc('.rv-comments > summary').click()
  const preview=loc('[data-rvcomment="0"]')
  assert.equal(await preview.locator('.rc-severity').textContent(),'Medium Severity')
  assert.match(await preview.textContent(),/Medium Severity Check the test/)
  assert.doesNotMatch(await preview.textContent(),/###|\*\*|<!--/)
  assert.equal(await loc('.rv-comment-unmatched .rd-comment-body strong').textContent(),'previous revision')
  await loc('.rv-comment-unmatched button.rc-location').click()
  await loc('.rv-notice').filter({hasText:'not listed'}).waitFor()
  assert.equal(requestedRevision.get('repo'),repo)
  assert.equal(requestedRevision.get('number'),String(pull.number))
  assert.equal(requestedRevision.get('pullHead'),review.headSha)
  assert.equal(requestedRevision.get('id'),oldCommit)
  await active(1)
  await preview.click()
  await active(2)
  assert.equal(await loc('.rd-comment-body h3').textContent(),'Check the test')
  await loc('.rv-comments > summary').click()
  await file(1).click()
  assert.deepEqual(await loc('[data-rvdir] .clip').allTextContents(),
    ['Assets','Features/Events','Runtime','Tests','Shared/UI','Docs/A & B'])
  assert.equal(await file(5).locator('strong').textContent(),'<reward>.md')
  assert.equal(await file(2).locator('b').textContent(),'1')
  const folder=loc('[data-rvdir][title="Assets/Features/Events"]')
  await folder.click()
  assert(!await file(1).isVisible())
  await loc('#rv-findfile').fill('tests/rew')
  assert(await file(2).isVisible())
  assert.equal(await loc('[data-rvfile]').count(),1)
  await loc('#rv-findfile').fill('')
  assert(!await file(2).isVisible())
  await loc('#rv-findfile').blur()
  await page.keyboard.press('j')
  await active(3)
  assert(await file(3).isVisible())
  await loc('[data-viewed="3"]').click()
  await loc('[data-rv="hide-viewed"]').click()
  assert.equal(await file(3).count(),0)
  await page.keyboard.press('j')
  await active(2)
  await loc('[data-rv="hide-viewed"]').click()
  await loc('[data-rv="folders"]').click()
  assert(!await file(2).isVisible())
  assert(await file(0).isVisible())
  await loc('[data-rv="folders"]').click()
  assert(await file(2).isVisible())
  await loc('.rv-filelist > [data-rvdir]').first().click()
  await loc('.rv-filelist > [data-rvdir]').last().click()
  await page.getByRole('button',{name:'Expand all folders'}).click()
  assert(await file(2).isVisible())
  await loc('.rd-comment-action').click()
  await loc('.rd-input').fill('Unsaved draft')
  await layout('list').click()
  await active(2)
  assert.equal(await loc('.rd-input').inputValue(),'Unsaved draft')
  assert.equal(await file(2).locator('small').textContent(),'Assets/Features/Events/Tests/')
  assert.equal(await loc('[data-rvfile]').last().getAttribute('data-rvfile'),'2')
  assert.equal(await loc('[data-rvdir]').count(),0)
  await loc('.rd-cancel').click()
  await open()
  assert.equal(await layout('list').getAttribute('aria-pressed'),'true')
  await page.setViewportSize({width:900,height:620})
  await loc('[data-rv="toggle-files"]').click()
  await layout('tree').click()
  await file(4).click()
  await active(4)
  assert(!await loc('.rv-files').isVisible())
  await page.setViewportSize({width:1366,height:768})
  await open()
  assert.equal(await layout('tree').getAttribute('aria-pressed'),'true')
  assert.deepEqual(errors,[])
  console.log('PASS: tree, search, folds, filtered navigation, duplicate names, drafts, layout persistence and narrow overlay')
}finally{await browser.close()}
