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
   if(path==='/api/pulls')return route.fulfill({json:{repository:repo,accountId,source:'github',list:{items,total:4,authors:['Demo']}}})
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
     await wait(350)
     return route.fulfill({json:data}).catch(()=>{})
   }
   if(path==='/api/status'&&params.has('revision')){
     const sha=params.get('revision')
     if(sha!==active)return route.fulfill({status:410,json:{}})
     return route.fulfill({json:{ready:false,stats:{monitor:monitor(sha),serverId,overall:0}}})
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
 }
}catch(e){console.error((await page.locator('body').innerText()).slice(-1800));throw e}
finally{server.kill();await browser.close()}
