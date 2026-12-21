// node tests/assembly-browser.mjs [path/to/CodeAtlas.dll] with the same Edge setup as hover.mjs.
import assert from 'node:assert/strict'
import {testAssemblyMotion,testAssemblyWorker} from './assembly-motion.mjs'
import {execFileSync,spawn} from 'node:child_process'
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import {join,resolve} from 'node:path'
import {tmpdir} from 'node:os'
import {setTimeout as pause} from 'node:timers/promises'

const {chromium}=createRequire(resolve('.atlas/browser/package.json'))('playwright-core')
const root=mkdtempSync(join(tmpdir(),'CodeAtlas assembly graph '))
const repo=join(root,'repo')
const env={...Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key))),
  GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(root,'gitconfig'),GIT_ALLOW_PROTOCOL:'file'}
const git=(...args)=>execFileSync('git',args,{cwd:repo,env,stdio:'pipe',encoding:'utf8'}).trim()
const api='Features.Chat.Public',impl='Features.Chat.Internal'
function assembly(name,references,source){
  const dir='Assets/'+name.replaceAll('.','/')
  mkdirSync(join(repo,dir),{recursive:true})
  const definition=dir+'/'+name+'.asmdef',file=dir+'/Source.cs'
  writeFileSync(join(repo,definition),JSON.stringify({name,references},null,2))
  writeFileSync(join(repo,file),source)
  return {definition,file}
}

let server,closed,browser,log=''
const errors=[]
try{
  assembly('Common.Time',[],'public struct TimeStamp {}\n')
  assembly('Common.Physics',[],'public struct Velocity {}\n')
  const contract=assembly(api,['Common.Time'],'public interface IChat { TimeStamp Last { get; } }\n')
  const {file}=assembly(impl,[api,'Common.Time'],'public class Chat : IChat {\n    public TimeStamp Last => default;\n}\n')
  git('init','-q','-b','develop')
  git('add','Assets')
  git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','--no-gpg-sign','-qm','Chat contracts')
  const commit=message=>{
    git('add','Assets')
    git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','--no-gpg-sign','--allow-empty','-qm',message)
    return git('rev-parse','HEAD')
  }
  const initial=git('rev-parse','HEAD')
  git('switch','-qc','topic')
  const removed=join(repo,'Assets/Features/Chat/Internal/Temporary.cs')
  writeFileSync(removed,'public class Temporary {}\n')
  const topic=commit('Add temporary class')
  git('switch','-q','develop')
  commit('Parallel work')
  git('-c','user.name=Test','-c','user.email=test@example.invalid','merge','--no-ff','--no-gpg-sign','-qm','Join topic','topic')
  const parent=git('rev-parse','HEAD')
  rmSync(removed)
  const deletion=commit('Delete temporary class')
  for(let i=0;i<14;i++)commit('Log fixture '+i+' with a longer subject to exercise line wrapping in the commit history')
  const sha=git('rev-parse','HEAD')
  // A checkout edit must not affect graph edges or the asmdef opened from them.
  writeFileSync(join(repo,contract.definition),'{}')
  server=spawn('dotnet',[process.argv[2]??'bin/Release/net10.0/CodeAtlas.dll','--desktop','--offline','--unity',
    '--repo',repo,'--ref','develop','--watch','1','--cache-dir',join(root,'cache')],{env,windowsHide:true})
  closed=new Promise(done=>server.once('close',done))
  for(const stream of [server.stdout,server.stderr])stream.on('data',chunk=>log+=chunk)
  let base
  for(let i=0;i<300&&!base;i++){
    if(server.exitCode!=null)break
    base=/CODEATLAS_READY (http:\/\/127\.0\.0\.1:\d+)/.exec(log)?.[1]
    if(!base)await pause(75)
  }
  assert(base,'Desktop handshake missing')
  browser=await chromium.launch({executablePath:process.env.CODEATLAS_CHROMIUM||
    process.env['ProgramFiles(x86)']+'/Microsoft/Edge/Application/msedge.exe',headless:true})
  const page=await browser.newPage({viewport:{width:1260,height:800}})
  page.setDefaultTimeout(10000)
  page.on('pageerror',err=>errors.push(err.message))
  const requests=[]
  page.on('request',req=>{
    const url=new URL(req.url())
    if(url.pathname==='/api/assemblies')requests.push(url.searchParams.get('sha'))
  })
  const tab=page.locator('.workspaceNav [data-rv=assemblies]')
  const dialog=page.locator('#assemblyWorkspace')
  const graph=dialog.locator('#atlas-space')
  const heading=graph.locator('.selection h2')
  const selected=async name=>{
    await heading.filter({hasText:name}).waitFor()
    assert.equal(await heading.innerText(),name)
  }
  const search=async name=>{
    const input=graph.locator('input[type=search]')
    await input.fill(name)
    await graph.locator('.results [data-node]').filter({hasText:name}).first().waitFor()
    await input.press('Enter')
    await selected(name)
  }
  const mode=async name=>{
    const button=graph.locator('[data-mode="'+name+'"]')
    await button.click()
    assert.equal(await button.getAttribute('aria-pressed'),'true')
  }
  const hash=()=>new URLSearchParams(new URL(page.url()).hash.slice(1))
  const line=page.locator('#code .line.current[data-line="2"]').filter({hasText:'TimeStamp'})
  await page.goto(base+'/#'+new URLSearchParams({file,line:2,col:5}))
  await line.waitFor()
  const theme=()=>page.locator('html').getAttribute('data-theme')
  const settings=page.locator('header [data-action=settings]')
  assert.equal(await theme(),'indigo')
  await settings.click()
  for(const [name,color] of [['Rider','rgb(30, 31, 34)'],['Graphite','rgb(17, 22, 31)']]){
    await page.getByRole('radio',{name}).check()
    assert.equal(await theme(),name.toLowerCase())
    assert.equal(await page.locator('body').evaluate(el=>getComputedStyle(el).backgroundColor),color)
  }
  await page.reload()
  await line.waitFor()
  assert.equal(await theme(),'graphite')
  await settings.click()
  await page.getByRole('radio',{name:'Indigo'}).check()
  await page.keyboard.press('Escape')
  assert.equal(await page.locator('body').evaluate(el=>getComputedStyle(el).backgroundColor),'rgb(17, 20, 38)')
  await tab.click()
  await graph.locator('canvas.network').waitFor()
  await graph.locator('.waiting').waitFor({state:'hidden'})
  await selected(impl)
  const ignore=graph.locator('[data-op=common]')
  assert.equal(await ignore.innerText(),'Ignore Common +2')
  const counts=graph.locator('.counts')
  assert.equal(await ignore.getAttribute('aria-pressed'),'true')
  assert.match(await counts.innerText(),/^2 assemblies/)
  await testAssemblyMotion(page,graph)
  await testAssemblyWorker(page)
  await search('Common.Time')
  assert.match(await counts.innerText(),/^3 assemblies/)
  await search('Common.Physics')
  assert.match(await counts.innerText(),/^3 assemblies/)
  assert.equal(await ignore.getAttribute('aria-pressed'),'true')
  await search(impl)
  await ignore.click()
  assert.match(await graph.locator('.counts').innerText(),/^4 assemblies/)
  assert.equal(await tab.getAttribute('aria-current'),'page')
  await mode('focus')
  assert.match(await graph.locator('.counts').innerText(),/^3 assemblies/)
  await search(api)
  assert.equal(hash().get('assemblies'),api)
  assert.equal(hash().get('file'),file)
  const usedBy=graph.locator('.ag-list').filter({hasText:'Used by'})
  await usedBy.locator('[data-node]').filter({hasText:impl}).click()
  await selected(impl)
  assert.match(await graph.locator('.selection .summary').innerText(),/^3 lines/)
  await mode('groups')
  await selected('Features.Chat')
  assert.match(await graph.locator('.selection .summary').innerText(),/^4 lines/)
  await graph.locator('button[data-op=expand]').click()
  await selected(impl)
  await graph.locator('[data-op=collapse]').click()
  await selected('Features.Chat')
  await graph.locator('button[data-op=expand]').waitFor()
  await graph.locator('.waiting').waitFor({state:'hidden'})
  await graph.locator('[data-op=plus]').click()
  await graph.locator('[data-op=plus]').click()
  await selected(impl)
  await graph.locator('[data-op=collapse]').click()
  await selected('Features.Chat')
  await dialog.locator('.workspaceNav [data-rv=close]').click()
  await dialog.waitFor({state:'hidden'})
  await line.waitFor()
  assert.equal(hash().get('file'),file)
  assert.equal(hash().has('assemblies'),false)
  await settings.click()
  await page.locator('[data-settings-section=assemblies]').click()
  const fields=page.locator('.assemblyPrefixes input')
  const values=()=>fields.evaluateAll(inputs=>inputs.map(el=>el.value))
  const prefix=fields.first()
  assert.deepEqual(await values(),['Common.','Zenject','UniTask'])
  assert.equal(await prefix.inputValue(),'Common.')
  await prefix.fill('Features.')
  await page.locator('.assemblyPrefixes [data-add]').click()
  await fields.last().fill('Gameplay.')
  await page.locator('.assemblyPrefixes li button').nth(1).click()
  await page.keyboard.press('Escape')
  await tab.click()
  await ignore.waitFor()
  assert.equal(await ignore.getAttribute('aria-pressed'),'false')
  await ignore.click()
  assert.match(await counts.innerText(),/^2 assemblies/)
  await search(api)
  assert.match(await counts.innerText(),/^3 assemblies/)
  await dialog.locator('.workspaceNav [data-rv=close]').click()
  await settings.click()
  await page.locator('[data-settings-section=assemblies]').click()
  assert.deepEqual(await values(),['Features.','UniTask','Gameplay.'])
  await page.locator('.assemblyPrefixes [data-reset]').click()
  assert.deepEqual(await values(),['Common.','Zenject','UniTask'])
  await page.keyboard.press('Escape')
  console.log('PASS Common filter, reveal one assembly, toggle persistence, edit and reset prefix')
  await tab.click()
  await search(api)
  await graph.locator('[data-op=open]').click()
  await dialog.waitFor({state:'hidden'})
  await page.locator('#code').filter({hasText:api}).waitFor()
  assert.equal(hash().get('file'),contract.definition)
  assert(!hash().has('assemblies'))
  assert.deepEqual(requests,[sha],'The second open should reuse the graph of this commit')
  // Make the initial commit details arrive after scrolling, independent of Git speed.
  let releaseDetails
  const delayed=new Promise(resolve=>{releaseDetails=resolve})
  await page.route('**/api/commit?*',async route=>{
    await delayed
    await route.continue()
  },{times:1})
  await page.locator('.workspaceNav [data-rv=commits]').click()
  const review=page.locator('#reviews')
  const row=id=>review.locator('[data-commit-id="'+id+'"]')
  const action=name=>review.locator('[data-rv="'+name+'"]').first()
  await row(parent).locator('.cl-merge').waitFor()
  const grip=review.getByRole('separator',{name:'Commit history width'})
  const paneWidth=async()=>Math.round((await review.locator('.rv-side').boundingBox()).width)
  const original=await paneWidth()
  const dragPane=async dx=>{
    const box=await grip.boundingBox()
    const x=box.x+box.width/2,y=box.y+box.height/2
    await page.mouse.move(x,y)
    await page.mouse.down()
    await page.mouse.move(x+dx,y,{steps:6})
    await page.mouse.up()
  }
  await review.locator('.rv-list').evaluate(el=>el.scrollTop=380)
  const firstVisible=()=>review.locator('.rv-list').evaluate(list=>{
    const top=list.getBoundingClientRect().top
    return [...list.querySelectorAll('[data-commit-id]')].find(row=>row.getBoundingClientRect().bottom>top).dataset.commitId
  })
  const visible=await firstVisible()
  assert.notEqual(visible,sha)
  releaseDetails()
  await review.locator('.rv-summary').waitFor()
  assert.equal(await firstVisible(),visible,'Late commit details must not reset the log')
  await dragPane(210)
  assert.equal(await paneWidth(),original+210)
  assert.equal(await firstVisible(),visible)
  await grip.press('ArrowRight')
  assert.equal(await paneWidth(),original+226)
  await page.setViewportSize({width:920,height:800})
  await page.waitForFunction(()=>document.querySelector('.rv-side').offsetWidth<=490)
  await page.setViewportSize({width:800,height:800})
  assert.equal(await grip.isVisible(),false)
  await page.setViewportSize({width:1260,height:800})
  await page.waitForFunction(w=>document.querySelector('.rv-side').offsetWidth===w,original+226)
  await action('close').click()
  await page.locator('.workspaceNav [data-rv=commits]').click()
  await grip.waitFor()
  assert.equal(await paneWidth(),original+226)
  await grip.dblclick()
  assert.equal(await paneWidth(),original)
  console.log('PASS commit pane drag, scroll anchor, keyboard, narrow window, reopen and reset')
  await row(topic).click()
  await action('change-map').click()
  await selected(impl)
  assert.equal(requests.at(-1),topic)
  await graph.locator('.ag-changes button').click()
  assert.equal(hash().get('commit'),topic)
  await row(deletion).click()
  await action('parent-map').click()
  await selected(impl)
  assert.equal(requests.at(-1),parent)
  await page.keyboard.press('Escape')
  assert.equal(hash().get('commit'),deletion)
  await row(initial).click()
  await action('change-map').click()
  const jump=graph.locator('.ag-changes select')
  await jump.waitFor()
  assert.equal(await jump.locator('option:not([disabled])').count(),4)
  await jump.selectOption({label:api+' · 2'})
  await selected(api)
  await page.locator('.workspaceNav [data-rv=commits]').click()
  assert.equal(hash().get('commit'),initial)
  const queue=review.locator('.rv-list')
  const y=async()=>Math.round((await row(sha).boundingBox()).y)
  await queue.evaluate(el=>el.scrollTop=42)
  const offset=await y()
  const refresh=async()=>{
    await Promise.all([page.waitForResponse(r=>r.url().includes('/api/history?')),action('refresh').click()])
    await queue.locator('[data-commit-id]').first().waitFor()
    await review.locator('.rv-list[aria-busy]').waitFor({state:'detached'})
  }
  await refresh()
  assert.equal(await y(),offset)
  assert.equal(hash().get('commit'),initial)
  await review.locator('#rv-query').fill('Parallel work')
  await review.locator('#rv-query').press('Enter')
  await review.locator('.rv-outside [data-rv=reset]').waitFor()
  assert.equal(await queue.locator('.cl-rail').count(),0)
  assert.equal(hash().get('commit'),initial)
  await review.locator('.rv-outside [data-rv=reset]').click()
  await row(sha).waitFor()
  assert.equal(await y(),offset)
  // Move the watched ref. The selected commit and top row are deliberately different.
  git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','--allow-empty','--no-gpg-sign','-qm','Fresh head')
  await review.locator('.branchReady button').click({timeout:20000})
  await queue.getByText('Fresh head').waitFor()
  await row(initial).locator('strong').waitFor()
  await action('change-map').waitFor()
  await page.waitForFunction(id=>document.querySelector('.rv-current[data-commit-id]')?.dataset.commitId===id,initial)
  await page.waitForTimeout(300)
  assert(Math.abs(await y()-offset)<=2,'Restored SHA must keep its viewport offset')
  assert.equal(hash().get('commit'),initial)
  // Only the PR envelope is simulated. Its historical Unity graph and file
  // ownership must come from the real indexed commit, not the newer Code tab.
  const origin='Fixture/Atlas'
  const pull={number:7,title:'Bring in Chat',author:'Test',state:'open',date:'2026-11-10',url:''}
  await page.route('**/api/reviews?*',route=>route.fulfill({json:{repositories:[origin],origin,offline:true}}))
  await page.route('**/api/pulls?*',route=>route.fulfill({json:{
    repository:origin,source:'github',list:{items:[pull],authors:['Test'],total:1}}}))
  await page.route('**/api/pull?*',route=>route.fulfill({json:{
    pull,base:'develop',head:'topic',headSha:initial,files:[{path:file,status:'added',additions:1,deletions:0,
      patch:'@@ -0,0 +1 @@\n+public class Chat : IChat {'}],comments:[],body:'',canComment:false}}))
  await page.goto(base+'/?fixture=review#pr=7&repo=Fixture%2FAtlas&source=github')
  await action('change-map').click()
  await selected(impl)
  assert.equal(requests.at(-1),initial)
  await graph.locator('.ag-changes button').click()
  assert.equal(hash().get('pr'),'7')
  assert.equal(hash().get('diff'),file)
  await page.goto(base+'/?fixture=common#assemblies=Common.Time')
  await selected('Common.Time')
  assert.equal(await ignore.getAttribute('aria-pressed'),'true')
  assert.match(await counts.innerText(),/^3 assemblies/)
  await search(api)
  await mode('focus')
  await graph.locator('.waiting').waitFor({state:'hidden'})
  assert.match(await counts.innerText(),/^3 assemblies · 2 references/)
  console.log('PASS Common deep link reveals a single exception with both directions visible')
  await page.route('**/api/assemblies?*',route=>route.fulfill({json:{assemblies:
    ['Common.Clock','Zenject','Zenject.Editor','UniTask','UniTask.Linq','UI.UniTask','Commonwealth']
      .map(name=>({name,files:1,lines:10,references:[]}))}}))
  await page.goto(base+'/?fixture=layers#assemblies=Commonwealth')
  await selected('Commonwealth')
  assert.match(await counts.innerText(),/^2 assemblies/)
  await search('Zenject.Editor')
  assert.match(await counts.innerText(),/^3 assemblies/)
  await search('UniTask')
  assert.match(await counts.innerText(),/^3 assemblies/)
  await ignore.click()
  assert.match(await counts.innerText(),/^7 assemblies/)
  await ignore.click()
  await page.route('**/api/assemblies?*',route=>route.fulfill({json:{assemblies:[
    {name:'Zenject',files:1,lines:10,references:[]}
  ]}}))
  await page.goto(base+'/?fixture=only-hidden#assemblies=')
  await selected('No visible assemblies')
  await search('Zenject')
  assert.match(await counts.innerText(),/^1 assembly · 0 references/)
  console.log('PASS shared prefix filter, exact names, packages, prefix boundaries and individual search')
  assert.deepEqual(errors,[])
  console.log('PASS assembly search, dependency, group expansion, Git asmdef, commit and parent maps, filter and update anchors')
}catch(error){
  const failed=browser?.contexts()[0]?.pages()[0]
  if(failed)await failed.screenshot({path:'.atlas/assembly-failure.png'}).catch(()=>{})
  console.error(log.slice(-1000),errors)
  throw error
}finally{
  await browser?.close()
  if(server){
    server.stdin.end()
    await closed
  }
  rmSync(root,{recursive:true,force:true,maxRetries:3})
}
