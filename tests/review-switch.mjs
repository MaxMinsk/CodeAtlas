// Optional browser benchmark. Run from the repo root after dotnet build -c Release.
// npm install --prefix .atlas/browser --no-save playwright-core
// Set CODEATLAS_CHROMIUM to the Chrome/Edge executable if not using Edge on Windows.
// node tests/review-switch.mjs [path/to/CodeAtlas.dll] [optional 0.1.11 wwwroot directory]
// The optional baseline is just the old UI. Both use one demo backend and identical
// mocked PR responses. The 350ms delay is synthetic. No remote account is needed.
import {createRequire} from 'node:module'
import {createServer} from 'node:net'
import {once} from 'node:events'
import {spawn} from 'node:child_process'
import {setTimeout as wait} from 'node:timers/promises'
import assert from 'node:assert/strict'
import {resolve} from 'node:path'

const {chromium}=createRequire(resolve('.atlas/browser/package.json'))('playwright-core')
const baseline=process.argv[3]
const probe=createServer().listen(0,'127.0.0.1')
await once(probe,'listening')
const {port}=probe.address()
await new Promise(done=>probe.close(done))
const base='http://127.0.0.1:'+port
const browser=await chromium.launch({
  executablePath:process.env.CODEATLAS_CHROMIUM||process.env['ProgramFiles(x86)']+'/Microsoft/Edge/Application/msedge.exe',
  headless:true,args:['--disable-background-networking']
})
const server=spawn('dotnet',[process.argv[2]||'bin/Release/net10.0/CodeAtlas.dll','--port',String(port),'--watch','0'],{windowsHide:true})
server.stderr.on('data',data=>process.stderr.write(data))
let page
const repo='Test/Fixture'
const errors=[]
try{
 for(let i=0;i<80;i++){try{if((await fetch(base)).ok)break}catch{}await wait(200)}
 for(const mode of (baseline?['old','new']:['new'])){
 page=await browser.newPage({viewport:{width:1160,height:768}})
 await page.addInitScript(()=>{
   localStorage.setItem('atlas.reviewFlow','single')
   Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.copied=text}}})
 })
 page.setDefaultTimeout(5000)
 page.on('pageerror',error=>{console.log('error',error.message);errors.push(error)})
 let requests=0,files=0,aborted=0,calls=[],posts=0,rev=0
 const accountId='editor'
 const items=[1,2,3,4].map(number=>({number,title:'PR '+number,state:'open',author:'Demo',date:'2026-01-11',url:''}))
 const sha=n=>(n===1&&rev?'f':n.toString()).repeat(40)
 const monitor=sha=>({target:sha,building:true,items:[{sha,state:'queued',position:1,progress:0}]})
 let active
 await page.route('**/*',async route=>{
   const req=route.request()
   if(!req.url().startsWith(base))return route.abort()
   const url=new URL(req.url()),path=url.pathname,params=url.searchParams
   if(mode==='old'&&/\.(css|js)$/.test(path))return route.fulfill({path:resolve(baseline,path.slice(1))})
   if(path==='/api/reviews')return route.fulfill({json:{repositories:[repo],origin:repo}})
   if(path==='/api/pulls'){
     const filtered=params.get('requested')==='true'?[items[1]]:items
     return route.fulfill({json:{repository:repo,accountId,source:'github',list:{items:filtered,total:filtered.length,authors:['Demo']}}})
   }
   if(path==='/api/pull/commits')return route.fulfill({json:{items:[
     {sha:sha(6),message:'First change',author:'Reviewer',date:'2026-01-11'},
     {sha:sha(2),message:'Second change',author:'Demo',date:'2026-01-12'}],more:false}})
   if(path==='/api/pull/commit')return route.fulfill({json:{
     sha:params.get('id'),message:'First change',author:'Reviewer',date:'2026-01-11',parent:sha(5),
     files:[{path:'Early.cs',status:'added',patch:'@@ -0,0 +1 @@\n+class Early {}',additions:1,deletions:0}]}})
   if(path==='/api/pull'){
     requests++
     const n=Number(params.get('number'))
     const headSha=sha(n)
     const diffKey=accountId+'-'+n+'-'+headSha
     const filesReused=params.get('knownDiff')===diffKey
     const name=n===1&&rev?'Updated':String(n)
     if(!filesReused)files++
     const ext=n>2?'cs':'txt'
     const data={pull:items[n-1],head:'feature#'+n,base:'develop',headSha,diffKey,filesReused,body:'Hello',canComment:true,reviewer:'editor',accountId,comments:[],
       files:filesReused?[]:['Foo','Bar'].map(path=>({path:path+name+'.'+ext,status:'modified',patch:'@@ -1 +1 @@\n-// old\n+class F'+name+' {}',additions:1,deletions:1}))}
     if(!filesReused&&n===2){
       data.files[1].patch+='\n@@ -20,0 +20,100 @@\n'+Array.from({length:100},(_,i)=>'+row '+i).join('\n')
       data.files[1].additions+=100
     }
     await wait(350)
     return route.fulfill({json:data}).catch(()=>{})
   }
   if(path==='/api/status'&&params.has('revision')){
     const sha=params.get('revision')
     if(sha!==active)return route.fulfill({status:410,json:{}})
     return route.fulfill({json:{ready:false,stats:{monitor:monitor(sha),serverId,overall:0}}})
   }
   if(path==='/api/status'&&mode==='new'){
     const status=await (await route.fetch()).json()
     status.stats.githubRepository=repo
     return route.fulfill({json:status})
   }
   if(path==='/api/revision'){
     calls.push({route:'open',...Object.fromEntries(params)})
     active=params.get('id')
     return route.fulfill({json:{sha:active}})
   }
   if(path==='/api/revision/release'){
     calls.push({route:'release',...Object.fromEntries(params)})
     if(active===params.get('id'))active=null
     return route.fulfill({json:{released:true}})
   }
   if(req.method()==='POST'){posts++;return route.abort()}
   return route.continue()
 })
 const serverId=(await(await fetch(base+'/api/status')).json()).stats.serverId
 page.on('requestfailed',req=>{if(req.url().includes('/api/pull?'))aborted++})
 await page.goto(base)
 await page.locator('#code span').first().waitFor()
 if(mode==='new'){
   const status=await (await fetch(base+'/api/status')).json()
   const path=new URLSearchParams(new URL(page.url()).hash.slice(1)).get('file')
   const line=page.locator('#code [data-line="2"] .lineno')
   await line.click({button:'right'})
   await page.locator('#popup .copy-github').click()
   assert.equal(await page.evaluate(()=>window.copied),'https://github.com/'+repo+'/blob/'+status.sha+'/'+path+'#L2')
   const prefix='https://github.com/'+repo+'/blob/'+status.sha+'/'+path
   for(const reverse of [false,true]){
     await page.evaluate(reverse=>{
       const pre=n=>document.querySelector('#code [data-line="'+n+'"] pre')
       const first=pre(1), last=pre(4)
       // Stop at column zero on the blank fourth row.
       const selection=getSelection()
       if(reverse)selection.setBaseAndExtent(last,0,first,0)
       else selection.setBaseAndExtent(first,0,last,0)
     },reverse)
     await page.locator('#code [data-line="2"] pre').click({button:'right',position:{x:16,y:9}})
     await page.locator('#popup .copy-github').click()
     assert.equal(await page.evaluate(()=>window.copied),prefix+'#L1-L3')
   }
 }
 await page.locator('#pulls').click()
 await page.locator('.rd-header').waitFor()
 const visit=async i=>page.evaluate(async n=>{
   const start=performance.now()
   document.querySelector('[data-row="'+(n-1)+'"]').click()
   for(let i=0;i<300;i++){
     await new Promise(r=>requestAnimationFrame(r))
     if(document.querySelector('.rd-header')?.innerText.includes('Foo'+n+'.'))return Math.round(performance.now()-start)
   }
   throw Error('timeout')
 },i)
 await visit(2)
 const times=[]
 for(const i of [1,2,1,2,1,2]){
   times.push(await visit(i))
   await wait(420)
 }
 const sorted=[...times].sort((a,b)=>a-b)
 console.log(mode,{times,medianMs:(sorted[2]+sorted[3])/2,requests,files})
 if(mode==='old'){
   assert.equal(requests,8);assert.equal(files,8)
   await page.close();continue
 }
 assert.equal(requests,8)
 assert.equal(files,2)
 rev++
 await visit(1)
 await page.locator('.rd-header',{hasText:'FooUpdated.txt'}).waitFor()
 console.log('PASS stale SHA revalidation')
 await page.locator('[data-row="2"]').click()
 await page.locator('.rd-nav-status',{hasText:'Queued'}).waitFor()

 await page.keyboard.press('j')
 await page.locator('.rd-header',{hasText:'Bar3.cs'}).waitFor()
 await page.locator('.rd-nav-status',{hasText:'Queued'}).waitFor()
 assert.equal(calls.filter(c=>c.route==='open').length,1)
 await page.locator('[data-row="3"]').click()
 await page.locator('.rd-nav-status',{hasText:'Queued'}).waitFor()
 console.log('requests',calls.map(c=>[c.route,c.order,c.id.slice(0,4)]))
 assert.deepEqual(calls.map(c=>[c.route,c.order]),[['open','1'],['release','1'],['open','2']])
 await page.locator('[data-row="1"]').click()
 await page.locator('[data-row="0"]').click()
 await wait(500)
 console.log('aborted',aborted)
 assert(aborted>=1)
 assert.equal(posts,0)
 assert.deepEqual(errors,[])
 console.log('PASS queue release, in-flight cancellation, pending navigation sharing')
 const action=name=>page.locator('[data-rv="'+name+'"]')
 const diff=path=>page.locator('.rd-header',{hasText:path}).waitFor()
 const scroll=page.locator('.rd-scroll')
 await action('queue').click()
 await action('requested').click()
 await page.locator('.rv-outside').waitFor()
 assert.equal(await page.locator('.rv-row').count(),1)
 await diff('FooUpdated.txt')
 await page.locator('.rv-row').click()
 await diff('Foo2.txt')
 assert(await page.locator('.rv-outside').isHidden())
 await page.locator('[data-viewed="0"]').click()
 await action('hide-viewed').click()
 assert.equal(await page.locator('[data-rvfile]').count(),1)
 await page.locator('[data-rvfile="1"]').click()
 await diff('Bar2.txt')
 await page.locator('button.rd-hunk').first().click()
 await scroll.evaluate(el=>el.scrollTop=570)
 await page.locator('.rv-compact').waitFor()
 await action('pr-commits').click()
 await page.locator('[data-commit-id="'+sha(6)+'"]').click()
 await diff('Early.cs')
 assert.equal(new URLSearchParams(new URL(page.url()).hash.slice(1)).get('prCommit'),sha(6))
 assert.equal(await action('viewed').count(),0)
 assert.equal(await page.locator('.rd-add-comment').count(),0)
 await page.locator('.rd-nav-status',{hasText:'Queued'}).waitFor()
 assert.equal(calls.at(-1).id,sha(6))
 assert.equal(calls.at(-1).pullHead,sha(2))
 assert.equal(calls.at(-1).number,'2')
 await page.locator('.rd-add .rd-code').click({button:'right'})
 await page.locator('.rv-symbols .copy-github').click()
 assert.equal(await page.evaluate(()=>window.copied),'https://github.com/'+repo+'/blob/'+sha(6)+'/Early.cs#L1')
 assert(!await page.locator('.rv-index').evaluate(el=>el.textContent.includes('Queued')))
 await page.reload()
 await diff('Early.cs')
 await action('all-changes').click()
 await diff('Bar2.txt')
 assert.equal(await scroll.evaluate(el=>el.scrollTop),570)
 assert.equal(await page.locator('.rd-hunk-body[hidden]').count(),1)
 assert.equal(await page.locator('[data-viewed="0"]').getAttribute('aria-pressed'),'true')
 assert(!page.url().includes('prCommit='))
 assert.equal(posts,0)
 assert.deepEqual(errors,[])
 console.log('PASS requested reviews, per-file progress, commit selection, exact navigation, links, scroll and folds')
 }
 // Run the real Git-ref path too, including a full navigation to and from the editor.
 page=await browser.newPage({viewport:{width:1280,height:800}})
 page.setDefaultTimeout(9000)
 await page.addInitScript(()=>{
   localStorage.setItem('atlas.reviewFlow','single')
   Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.copied=text}}})
 })
 page.on('pageerror',error=>errors.push(error))
 await page.goto(base)
 await page.locator('#code span').first().waitFor()
 await page.locator('#pulls').click()
 await page.locator('[data-row="1"]').click()
 await page.locator('[data-rv="pr-commits"]').click()
 const entry=page.locator('[data-commit-id]').first()
 const id=await entry.getAttribute('data-commit-id')
 await entry.click()
 await page.locator('[data-rv="all-changes"]').waitFor()
 await page.locator('.sd-status').filter({hasText:'C#'}).waitFor()
 await page.locator('.rd-open').click()
 await page.waitForURL(url=>url.searchParams.get('revision')===id)
 await page.locator('#reviewBack').click()
 await page.locator('.rd-header').waitFor()
 assert.equal(new URLSearchParams(new URL(page.url()).hash.slice(1)).get('prCommit'),id)
 await page.locator('[data-rv="all-changes"]').click()
 await page.locator('[data-rv="viewed"]').waitFor()
 await page.locator('.rd-file-toggle').click()
 await page.locator('.rv-top [data-rv="close"]').first().click()
 await page.locator('#pulls').click()
 await page.locator('.rd-reveal-file').waitFor()
 assert.equal(await page.locator('.rv-number').textContent(),'#102')
 assert.deepEqual(errors,[])
 console.log('PASS demo Git commit → Open in code → Review → All changes')
 await page.locator('.rd-reveal-file').click()
 await page.locator('.sd-status').filter({hasText:'C#'}).waitFor()
 const diffFile=await page.locator('.rd-file-path').textContent()
 // Only lines in the provider patch can accept the draft below.
 const symbol=page.locator('.rd-row:not(.sd-extra) .rd-symbol').first()
 const symbolLine=await symbol.evaluate(el=>el.closest('.rd-row').children[1].textContent)
 await symbol.click({button:'right'})
 assert.equal(await page.locator('.rv-symbols .copy-github').count(),0,'Demo commits have no GitHub URL')
 await page.locator('.rv-symbols .copy-location').click()
 assert.equal(await page.evaluate(()=>window.copied),diffFile+':'+symbolLine)
 const target='Starfall.Core/World/Arena.cs'
 const url='https://github.com/demo/starfall/blob/'+id+'/'+target+'#L14-L17'
 await page.locator('.rd-comment-action').click()
 const draft=page.locator('.rd-input')
 await draft.fill('Check the call site before posting')
 const draftLine=new URL(page.url()).hash
 await page.locator('.rd-open').click()
 await page.locator('.rv-draft-exit [data-rv=edit]').click()
 await draft.waitFor()
 assert.equal(await draft.inputValue(),'Check the call site before posting')
 await page.evaluate(()=>{
   window.writeStorage=Storage.prototype.setItem
   Storage.prototype.setItem=function(){throw new Error('No space')}
 })
 await page.locator('.rd-open').click()
 await page.locator('.rv-draft-exit [data-rv=keep]').click()
 await page.locator('.rd-copy').waitFor()
 assert.equal(new URL(page.url()).hash,draftLine)
 await page.evaluate(()=>Storage.prototype.setItem=window.writeStorage)
 await page.locator('.rd-open').click()
 await page.locator('.rv-draft-exit [data-rv=keep]').click()
 await page.waitForURL(url=>url.searchParams.get('revision')===id)
 await page.locator('#reviewBack').click()
 await draft.waitFor()
 assert.equal(await draft.inputValue(),'Check the call site before posting')
 assert.equal(new URL(page.url()).hash,draftLine)
 assert.equal(await page.locator('.rd-comment-body').count(),0)
 console.log('PASS safe draft exit, storage failure and restore after Open in code')
 await page.locator('.rd-input').fill('<details>\n<summary>Additional Locations (1)</summary>\n\n- [Arena]('+url+')\n\n</details>')
 await page.getByRole('button',{name:'Save demo comment'}).click()
 await page.locator('.rd-comment-body summary').click()
 await page.locator('.rd-comment-body button.rc-location').click()
 await page.waitForURL(url=>url.searchParams.get('revision')===id)
 await page.locator('#code .current[data-line="14"]').waitFor()
 const hash=new URLSearchParams(new URL(page.url()).hash.slice(1))
 assert.equal(hash.get('file'),target)
 assert.equal(hash.get('endLine'),'17')
 assert.deepEqual(await page.locator('#code .linked-line').evaluateAll(rows=>rows.map(r=>+r.dataset.line)),[14,15,16,17])
 await page.locator('#code [data-line="13"] .lineno').click({button:'right'})
 await page.locator('#popup .copy-location').click()
 assert.equal(await page.evaluate(()=>window.copied),target+':13')
 assert.equal(await page.locator('#code .linked-line').count(),0)
 await page.locator('#code [data-line="14"] [data-id]').first().click({button:'right'})
 await page.locator('#popup [data-action="usages"]').waitFor()
 await page.locator('#popup .copy-location').click()
 assert.equal(await page.evaluate(()=>window.copied),target+':14')
 await page.locator('#reviewBack').click()
 await page.locator('.rd-comment-body summary').waitFor()
 assert.equal(await page.locator('.rv-number').textContent(),'#102')
 assert.equal(await page.locator('.rd-file-path').textContent(),diffFile)
 assert.deepEqual(errors,[])
 console.log('PASS Additional Locations → unchanged PR file, line range, Copy Location and return to review')
}catch(e){console.error((await page.locator('body').innerText()).slice(-1800));throw e}
finally{server.kill();await browser.close()}
