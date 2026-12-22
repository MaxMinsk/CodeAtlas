// Playwright setup as in review-switch.mjs. Use the demo Roslyn backend for
// real symbol navigation. Only GitHub timing and the PR provider are simulated.
import assert from 'node:assert/strict'
import {testWorkspaceNav} from './workspace-nav.mjs'
import {launchBrowser} from './browser.mjs'
import {spawn} from 'node:child_process'
import {testPort} from './loopback.mjs'
import {setTimeout as wait} from 'node:timers/promises'

const port=await testPort()
const base='http://127.0.0.1:'+port
const server=spawn('dotnet',[process.argv[2]||'bin/Release/net10.0/CodeAtlas.dll','--port',String(port),'--watch','0'],{windowsHide:true})
server.stdout.resume()
server.stderr.pipe(process.stderr)
const browser=await launchBrowser()
try{
  let status
  for(let i=0;i<140;i++){
    try{status=await (await fetch(base+'/api/status')).json();if(status.ready)break}catch{}
    await wait(150)
  }
  assert(status.ready)
  if(!process.env.CODEATLAS_RETURN_BASELINE)await testWorkspaceNav(browser,base)
  const page=await browser.newPage({viewport:{width:1380,height:820}})
  page.setDefaultTimeout(12000)
  const errors=[]
  page.on('pageerror',e=>errors.push(e.message))
  const repo='Studio/Starfall',accountId='current',number=9
  const item={number,state:'open',title:'Review daily rewards',author:'Contributor',date:'2026-12-16',url:''}
  const path=status.files.find(p=>p.endsWith('/DamageService.cs'))
  const source=await (await fetch(base+'/api/file?'+new URLSearchParams({path,sha:status.sha}))).json()
  const line=source.lines.findIndex(s=>s.includes('ApplyDamage(Character'))+1
  assert(line>0)
  const diffKey='current.9.basis.'+status.sha
  const details={headSha:status.sha,diffKey,accountId,body:'Demo PR',head:'feature/rewards',base:'develop',
    pull:item,canComment:true,reviewer:'Reviewer',comments:[],files:[{path,status:'modified',additions:1,deletions:0,
      patch:'@@ -'+(line-1)+',0 +'+line+',1 @@\n+'+source.lines[line-1]}]}
  let files=0,previews=0,checks=0,stale=false,miss=false,posting=0
  const decisions=[]
  let holdEditor,holdReview
  const delay=500
  const loc=s=>page.locator(s)
  await page.route('**/api/**',async route=>{
    const url=new URL(route.request().url())
    const p=url.searchParams
    const reply=json=>route.fulfill({json}).catch(()=>{})
    switch(url.pathname){
      case '/api/file':
        if(holdEditor)await holdEditor
        break
      case '/api/reviews':return reply({repositories:[repo],origin:repo})
      case '/api/pulls':
        await wait(delay)
        return reply({source:'github',repository:repo,accountId,list:{items:[item],total:1,authors:[]}})
      case '/api/pull/preview':
        assert.equal(p.get('knownDiff'),diffKey)
        assert.equal(p.get('repo'),repo)
        assert.equal(+p.get('number'),number)
        previews++
        return reply({preview:miss?null:details})
      case '/api/pull':{
        const reuse=!stale&&p.get('knownDiff')===diffKey
        if(!reuse)files++
        if(holdReview)await holdReview
        await wait(delay)
        checks++
        if(stale)return reply({...details,headSha:'c'.repeat(40),diffKey:'updated',files:[{...details.files[0],path:'Updated.txt'}]})
        return reply({...details,filesReused:reuse,files:reuse?[]:details.files})
      }
      case '/api/revision':return reply({sha:status.sha})
      case '/api/status':if(p.has('revision'))return reply(status);break
      case '/api/pull/review':{
        const decision=route.request().postDataJSON()
        decisions.push(decision)
        return reply({state:decision.event==='APPROVE'?'APPROVED':'CHANGES_REQUESTED'})
      }
      case '/api/pull/comment':posting++;return route.abort()
    }
    return route.continue()
  })
  await page.goto(base)
  await loc('#code .line').first().waitFor()
  const symbol=loc('.rd-symbol').filter({hasText:'Character'}).first()
  const time=async button=>{
    const start=performance.now()
    await button.click()
    await loc('.rd-header').waitFor()
    return Math.round(performance.now()-start)
  }
  const open=async()=>{
    await symbol.click({modifiers:['Control']})
    await page.waitForURL(u=>u.searchParams.has('revision')&&u.hash.includes('Character.cs'))
    await loc('#reviewBack').waitFor()
    await loc('#code .current').waitFor()
  }
  const first=await time(loc('#pulls'))
  if(!process.env.CODEATLAS_RETURN_BASELINE){
    const submit=loc('.rv-decision [type=submit]')
    await loc('.rv-submit-review').click()
    assert(await submit.isDisabled())
    await loc('.rv-decision [value=REQUEST_CHANGES]').click()
    assert(await submit.isDisabled())
    await loc('.rv-decision textarea').fill('Add coverage')
    await submit.click()
    await loc('.rv-decision').waitFor({state:'detached'})
    await loc('.rv-submit-review').click()
    await loc('.rv-decision [value=APPROVE]').click()
    await submit.click()
    await loc('.rv-decision').waitFor({state:'detached'})
    assert.deepEqual(decisions.map(d=>d.event),['REQUEST_CHANGES','APPROVE'])
    assert.equal(decisions[0].body,'Add coverage')
    assert(decisions.every(d=>d.accountId===accountId&&d.reviewer==='Reviewer'&&d.head===status.sha))
  }
  const times=[]
  for(let i=0;i<3;i++){
    await open()
    if(!process.env.CODEATLAS_RETURN_BASELINE)assert.equal(await loc('#branch').textContent(),'PR #9 · feature/rewards')
    times.push(await time(loc(i===1&&!process.env.CODEATLAS_RETURN_BASELINE?'#pulls':'#reviewBack')))
    assert.equal(await loc('.rd-file-path').textContent(),path)
    await loc('.rd-selected').waitFor()
    if(!process.env.CODEATLAS_RETURN_BASELINE){
      assert.equal(files,1)
      await loc('.rv-live').filter({hasText:'Comments refreshed'}).waitFor()
    }
  }
  console.log({delay,first,times,files,previews,checks})
  if(!process.env.CODEATLAS_RETURN_BASELINE){
    assert.equal(previews,3)
    assert.equal(checks,4)
    assert.equal(await page.evaluate(()=>JSON.stringify(sessionStorage).includes('ApplyDamage(Character')),false)
    await open()
    let resumeEditor,resumeReview
    holdEditor=new Promise(done=>resumeEditor=done)
    holdReview=new Promise(done=>resumeReview=done)
    await time(loc('#reviewBack'))
    await loc('.rv-live').filter({hasText:'Checking GitHub'}).waitFor()
    await loc('.rd-comment-action').click()
    await loc('.rd-input').fill('Do not post during refresh')
    await loc('.rd-publish').click()
    await loc('.rd-error').filter({hasText:'Checking the latest revision'}).waitFor()
    assert.equal(posting,0)
    await loc('.rd-cancel').click()
    resumeEditor()
    resumeReview()
    await loc('#code .current').waitFor()
    await loc('.rv-live').filter({hasText:'Comments refreshed'}).waitFor()
    assert.equal(new URLSearchParams(new URL(page.url()).hash.slice(1)).get('pr'),String(number))
    console.log('PASS preview is usable before the editor is loaded, publishing waits for validation')
    await open()
    miss=true
    await time(loc('#reviewBack'))
    assert.equal(files,2)
    await open()
    miss=false;stale=true
    await time(loc('#reviewBack'))
    await loc('.rd-file-path').filter({hasText:'Updated.txt'}).waitFor()
    await loc('.rv-top [data-rv="close"]').first().click()
    assert(!new URLSearchParams(new URL(page.url()).hash.slice(1)).has('pr'))
    assert.equal(posting,0)
    console.log('PASS warm PR return, cache miss and changed head')
  }
  assert.deepEqual(errors,[])
}finally{server.kill();await browser.close()}
