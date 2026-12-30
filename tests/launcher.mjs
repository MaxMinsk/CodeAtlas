// Exercise the bundled Projects UI with a local stand-in for native commands.
import assert from 'node:assert/strict'
import {resolve} from 'node:path'
import {launchBrowser} from './browser.mjs'

const browser=await launchBrowser()
try{
  const page=await browser.newPage()
  page.setDefaultTimeout(5000)
  const errors=[]
  page.on('pageerror',error=>errors.push(error.message))
  await page.route('**/*',route=>{
    const file=new URL(route.request().url()).pathname.slice(1)||'index.html'
    if(!/^[\w.-]+$/.test(file))return route.abort()
    // The smoke suite runs on a clean checkout before desktop:prepare copies these assets.
    const shared=['atlas.svg','icons.svg','jetbrains.woff2','theme.js','themes.css']
    return route.fulfill({path:resolve(shared.includes(file)?'wwwroot':'desktop/ui',file)})
  })
  await page.addInitScript(()=>{
    localStorage.setItem('autoUpdate','off')
    const project=(name,branch,unity=false,textOnly=false)=>({
      name,path:'/studio/'+name,branch,unity,textOnly,unityRefs:unity?'/refs':null
    })
    const projects=[project('Starfall','origin/develop',true),project('Tools','main'),
      project('Docs','HEAD',false,true),project('Legacy','origin/'+('long-'.repeat(12)),true,true),
      project('Unavailable','origin/release')]
    const branches=['feature/rewards','main','develop','team/'+('topic-'.repeat(10))]
    window.calls=[]
    window.__TAURI__={core:{invoke:async(command,args)=>{
      if(command==='desktop_theme')return 'indigo'
      if(command==='environment')return {git:'Git',projects}
      if(command==='pick_folder')return '/new-refs'
      if(command==='open_project'||command==='save_project'){
        window.calls.push({command,...args})
        return
      }
      const index=projects.findIndex(project=>project.path===args.path)
      if(command==='checkout_activity')return branches[index]?[{path:args.path,branch:branches[index],count:[3,1,0,1032][index]}]:[]
      if(command==='inspect')return {path:args.path,name:projects[index].name,unity:true,branches:['origin/develop','feature/rewards']}
      throw Error('Unexpected launcher command '+command)
    }}}
  })
  await page.goto('http://localhost/')
  const row=name=>page.getByRole('listitem').filter({has:page.getByRole('button',{name:'Edit '+name,exact:true})})
  const starfall=row('Starfall')
  const code=starfall.getByRole('button',{name:/Code.*origin\/develop/})
  const changes=starfall.getByRole('button',{name:/Changes.*feature\/rewards.*3 files/})
  await changes.waitFor()
  assert.match(await code.innerText(),/Code\s+origin\/develop/)
  assert.match(await changes.innerText(),/Changes\s+feature\/rewards\s+3 files/)
  assert.doesNotMatch(await starfall.innerText(),/HEAD/)
  const unavailable=await row('Unavailable').innerText()
  assert.match(unavailable,/Code\s+origin\/release/)
  assert.doesNotMatch(unavailable,/Changes|HEAD/)
  for(const [name,branch,count] of [['Tools','main','1 file'],['Docs','develop','0 files']]){
    const text=await row(name).innerText()
    assert.equal(text.split(branch).length,2)
    assert.match(text,/HEAD/)
    assert.ok(text.includes(count))
  }
  for(const [width,height] of [[760,520],[980,680],[1280,760],[1440,900]]){
    await page.setViewportSize({width,height})
    await page.evaluate(()=>document.fonts.ready)
    const overflow=await page.locator('main,.project,.project-branch,.project-changes,.project-branch span,.project-changes span')
      .evaluateAll(nodes=>nodes.filter(node=>node.scrollWidth>node.clientWidth+1).map(node=>node.className))
    assert.deepEqual(overflow,[],`Project labels must fit at ${width}px`)
    const left=await code.boundingBox(),right=await changes.boundingBox()
    assert.ok(left.x+left.width<=right.x)
  }
  const lastCall=()=>page.evaluate(()=>window.calls.at(-1))
  for(const [button,local] of [[code,false],[changes,true]]){
    await button.click()
    const call=await lastCall()
    assert.equal(call.command,'open_project')
    assert.equal(call.local,local)
    assert.equal(call.project.branch,'origin/develop')
    assert.ok(!('checkout' in call.project))
  }

  const dialog=page.getByRole('dialog')
  const group=dialog.getByRole('radiogroup',{name:'Analysis mode'})
  const refs=dialog.getByLabel('Unity references folder')
  async function selected(name){
    assert.equal(await group.getByRole('radio').count(),3)
    assert.equal(await group.getByRole('radio',{checked:true}).count(),1)
    assert.ok(await group.getByRole('radio',{name,exact:true}).isChecked())
    assert.equal(await refs.isVisible(),name==='Unity')
    assert.equal(await dialog.locator('details[open]').count(),0)
  }
  async function edit(project,mode){
    await page.getByRole('button',{name:'Edit '+project,exact:true}).click()
    await group.waitFor()
    await selected(mode)
  }
  async function save(mode,unityRefs=null){
    await dialog.getByRole('button',{name:'Save settings'}).click()
    await dialog.waitFor({state:'hidden'})
    const {command,project}=await lastCall()
    assert.equal(command,'save_project')
    assert.equal(project.unity,mode==='Unity')
    assert.equal(project.textOnly,mode==='Text only')
    assert.equal(project.unityRefs,unityRefs)
    await edit('Starfall',mode)
  }
  await page.setViewportSize({width:760,height:520})
  for(const [name,mode] of [['Tools','C#'],['Docs','Text only'],['Legacy','Text only']]){
    await edit(name,mode)
    await page.keyboard.press('Escape')
  }
  await edit('Starfall','Unity')
  assert.equal(await refs.inputValue(),'/refs')
  await dialog.getByLabel('Open Code on').selectOption('HEAD')
  await dialog.getByLabel(/Refresh index/).press('Tab')
  assert.equal(await group.getByRole('radio',{name:'Unity'}).evaluate(el=>document.activeElement===el),true)
  await page.keyboard.press('ArrowRight')
  await selected('Text only')
  await page.keyboard.press('ArrowLeft')
  assert.equal(await refs.inputValue(),'/refs')
  await page.keyboard.press('ArrowRight')
  await save('Text only')
  await group.getByRole('radio',{name:'Text only'}).press('ArrowRight')
  await selected('C#')
  await save('C#')
  await group.getByRole('radio',{name:'C#'}).press('ArrowRight')
  await selected('Unity')
  await dialog.getByRole('button',{name:'Choose folder'}).click()
  await save('Unity','/new-refs')
  assert.equal(await refs.inputValue(),'/new-refs')
  await page.keyboard.press('Escape')
  assert.match(await starfall.innerText(),/feature\/rewards\s+HEAD/)
  assert.equal((await starfall.innerText()).split('feature/rewards').length,2)
  assert.deepEqual(errors,[])
  console.log('PASS launcher Code and Changes targets, HEAD, keyboard analysis selection and saved flags')
}finally{await browser.close()}
