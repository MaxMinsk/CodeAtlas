// Optional Playwright test, same browser setup as review-switch.mjs.
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {resolve} from 'node:path'
const {chromium}=createRequire(resolve('.atlas/browser/package.json'))('playwright-core')
const browser=await chromium.launch({
  executablePath:process.env.CODEATLAS_CHROMIUM||process.env['ProgramFiles(x86)']+'/Microsoft/Edge/Application/msedge.exe',
  args:['--disable-background-networking']
})
try{
  const page=await browser.newPage({viewport:{width:1160,height:600}})
  page.setDefaultTimeout(5000)
  const errors=[],pending=[],polls=[]
  page.on('pageerror',e=>errors.push(e.message))
  const repo='Studio/Starfall'
  const items=['Update event rewards','Add daily challenges to the missions screen','Fix login after reconnect'].map((title,i)=>
    ({number:18255-i,title,date:'2026-12-18',state:'open',author:['Max','Mia','Alex'][i]}))
  await page.route('**/*',route=>{
    const {pathname:path,searchParams:q}=new URL(route.request().url())
    if(path==='/')return route.fulfill({contentType:'text/html',body:
      '<!doctype html><link rel="stylesheet" href="/ui.css"><link rel="stylesheet" href="/reviews.css">'+
      '<link rel="stylesheet" href="/diff.css"><dialog id="reviews"></dialog>'})
    if(path==='/api/reviews')return route.fulfill({json:{repositories:[repo],origin:repo}})
    if(path==='/api/pulls')return route.fulfill({json:{repository:repo,accountId:'fixture',source:'github',
      list:{items,total:items.length,authors:items.map(p=>p.author)}}})
    if(path==='/api/pull'){pending.push({route,id:q.get('progressId')});return}
    if(path==='/api/pull/progress'){
      polls.push(q.get('progressId'))
      return route.fulfill({json:{progress:{stage:'pages',files:100,totalFiles:148,comments:12,totalComments:12}}})
    }
    if(path!=='/vendor/markdown.js'&&!/^\/[\w.-]+$/.test(path))return route.abort()
    return route.fulfill({path:resolve('wwwroot',path.slice(1))})
  })
  await page.goto('http://localhost/')
  await page.evaluate(async()=>{
    const {createReviews}=await import('/reviews.js')
    const icon=(name,cls='')=>'<svg class="'+cls+'"><use href="/icons.svg#'+name+'"/></svg>'
    const getStatus=()=>({sha:'a'.repeat(40),stats:{name:'Starfall',branch:'origin/develop',serverId:'fixture',textOnly:true}})
    const reviews=createReviews({esc:String,icon,getStatus})
    reviews.snapshot('Starfall','origin/develop',getStatus().sha)
    void reviews.open()
  })
  const card=page.locator('.rv-read-card')
  await card.getByText(/18255/).waitFor()
  await page.locator('[data-row="1"]').click()
  await card.getByText(/18254/).waitFor()
  await card.locator('[aria-valuenow="100"]').waitFor()
  await card.locator('time').filter({hasText:/[1-9]/}).waitFor()
  assert.match(await card.innerText(),/100 \/ 148.*12 \/ 12/)
  assert.notEqual(pending[0].id,pending[1].id)
  assert.ok(pending[1].id)
  assert.equal(polls.at(-1),pending[1].id)
  async function centered(){
    const box=await card.boundingBox(),area=await page.locator('.rv-work').boundingBox()
    assert.ok(Math.abs(box.x+box.width/2-area.x-area.width/2)<2)
    assert.ok(Math.abs(box.y+box.height/2-area.y-area.height/2)<2)
  }
  await centered()
  if(process.env.CODEATLAS_READING_PREVIEW)await page.screenshot({path:process.env.CODEATLAS_READING_PREVIEW})
  await page.setViewportSize({width:390,height:650})
  await centered()
  await pending[1].route.fulfill({json:{pull:items[1],base:'develop',head:'daily',headSha:'b'.repeat(40),
    files:[],body:'',accountId:'fixture',comments:[]}})
  await page.locator('.rv-summary').waitFor()
  assert.equal(await card.count(),0)
  const n=polls.length
  await page.waitForTimeout(850)
  assert.equal(polls.length,n)
  assert.deepEqual(errors,[])
  console.log('PASS centered review progress, switching and cleanup')
}finally{await browser.close()}
