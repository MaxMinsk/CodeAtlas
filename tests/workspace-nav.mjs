// Called by review-return.mjs against the running demo server.
import assert from 'node:assert/strict'

export async function testWorkspaceNav(browser,base){
  const page=await browser.newPage({viewport:{width:1330,height:760}})
  page.setDefaultTimeout(5000)
  const errors=[]
  page.on('pageerror',e=>errors.push(e.message))
  await page.addInitScript(()=>{window.__TAURI__={core:{invoke:async(cmd,args)=>{
    if(cmd==='save_default_branch')window.savedBranch=args.branch
    return []
  }}}})
  let sha,lastFetchSuccess,chosen,preview=false,graphRequests=0
  const updated='a214e210'.repeat(5)
  await page.route('**/api/assemblies?*',route=>{
    graphRequests++
    assert(!preview,'No graph request before indexing is complete')
    assert.equal(new URL(route.request().url()).searchParams.get('sha'),sha)
    return route.fulfill({json:{warnings:['Missing external reference'],assemblies:[
      {name:'Combat.Core',path:'Game.asmdef',files:3,lines:17,references:[],external:['Input'],unresolvedExternal:['Input']}
    ]}})
  })
  await page.route('**/api/file?*',route=>{
    const path=new URL(route.request().url()).searchParams.get('path')
    if(path!=='Game.asmdef')return route.continue()
    return route.fulfill({json:{path,plainText:true,lines:['{"name":"Combat.Core"}'],blame:[],tokens:[],members:[]}})
  })
  await page.route('**/api/status?*',async route=>{
    const response=await route.fetch(),status=await response.json()
    sha=status.sha
    if(preview)Object.assign(status,{ready:false,preview:true})
    const pinned=new URL(route.request().url()).searchParams.has('sha')
    Object.assign(status.stats,{name:'unity-starfield',demo:false,canFetch:true,lastFetchSuccess,unityMode:true,
      mainReady:true,branch:chosen&&!pinned?chosen:'origin/develop',mainBranch:chosen||'origin/develop',
      mainSha:chosen?updated:sha,defaultBranch:chosen||'origin/develop'})
    return route.fulfill({json:status})
  })
  await page.route('**/api/branches/fetch*',route=>{
    lastFetchSuccess='2026-12-17T10:20:00Z'
    return route.fulfill({json:{lastFetchSuccess}})
  })
  await page.route('**/api/branches/default?*',route=>{
    const q=new URL(route.request().url()).searchParams
    assert.equal(q.get('expected'),'origin/develop')
    assert.equal(q.get('id'),updated)
    assert.equal(q.get('remote'),'false')
    chosen=q.get('branch')
    return route.fulfill({json:{branch:chosen}})
  })
  await page.route('**/api/branches?*',route=>route.fulfill({json:[
    {name:'feature/rewards',checkedOut:true,sha:'a214e210'.repeat(5),remote:false,message:'Update event rewards'},
    {name:'origin/develop',sha,remote:true,message:'Merge daily challenges'},
    {name:'develop',sha:'c3f832b0'.repeat(5),remote:false,message:'Update project settings'}
  ].map(row=>({...row,author:'Alex',date:'2026-12-17'}))}))
  const loc=selector=>page.locator(selector)
  await page.goto(base)
  await loc('#code .line').first().waitFor()
  await loc('#branch').filter({hasText:'origin/develop'}).waitFor()
  const screenshot=async mode=>{
    if(process.env.CODEATLAS_NAV_PREVIEW)await page.screenshot({path:process.env.CODEATLAS_NAV_PREVIEW+mode+'.png',
      clip:{x:0,y:0,width:1330,height:mode==='branches'?760:98}})
  }
  async function measure(section){
    assert.equal(await loc('.workspaceNav [aria-current]').getAttribute('data-rv'),section)
    const result=[]
    for(const width of [1600,1471,1330,1281,1131,1024,981,901,900,850,780,681,680,501,390,340,320]){
      await page.setViewportSize({width,height:760})
      const m=await page.evaluate(()=>{
        const node=document.querySelector('.workspaceNav'),bar=node.parentElement
        return {overflow:bar.scrollWidth-bar.clientWidth,navOverflow:node.scrollWidth-node.clientWidth,
          branchWidth:node.querySelector('#branch').clientWidth,buttons:[...node.children].map(el=>{
          const {x,y,width,height}=el.getBoundingClientRect()
          return [x,y,width,height]
        })}
      })
      assert.equal(m.overflow,0,section+' toolbar overflow at width '+width)
      assert.equal(m.navOverflow,0,section+' tabs overlap controls at width '+width)
      assert.ok(m.branchWidth>20,section+' branch hidden at width '+width)
      result.push(m.buttons)
    }
    await page.setViewportSize({width:1330,height:760})
    return result
  }
  await screenshot('code')
  const positions=await measure('close')
  const codeHash=new URL(page.url()).hash
  const assemblies=loc('.workspaceNav [data-rv=assemblies]')
  await page.keyboard.press('Alt+6')
  await loc('#assemblyWorkspace[open]').waitFor()
  assert.deepEqual(await measure('assemblies'),positions)
  assert.equal(await assemblies.count(),1)
  assert(new URLSearchParams(new URL(page.url()).hash.slice(1)).has('assemblies'))
  await loc('.workspaceNav [data-rv=close]').click()
  assert.equal(new URL(page.url()).hash,codeHash)
  await loc('#assemblyGraphLink').click()
  await loc('#assemblyWorkspace[open]').waitFor()
  await page.keyboard.press('Escape')
  await loc('#assemblyWorkspace').waitFor({state:'hidden'})
  assert.equal(new URL(page.url()).hash,codeHash)
  await loc('#pulls').click()
  await loc('.rv-summary').waitFor()
  await screenshot('pulls')
  assert.deepEqual(await measure('pulls'),positions)
  await loc('#reviews .rd-comment-action').first().click()
  const draft=loc('#reviews .rd-input').first()
  await draft.fill('Pending review comment')
  await assemblies.click()
  await page.keyboard.press('Alt+6')
  assert.equal(await draft.inputValue(),'Pending review comment')
  assert.equal(await loc('#assemblyWorkspace').isVisible(),false)
  await loc('#reviews .rd-cancel').first().click()
  await loc('#branchesButton').click()
  await loc('.branchRows li').first().waitFor()
  assert.equal(await loc('[data-checkout]').innerText(),'feature/rewards')
  assert.match(await loc('.branchCurrent').innerText(),/origin\/develop/)
  await loc('.branchFetch button').click()
  await loc('.branchFetch span').filter({hasText:'Last successful'}).waitFor()
  await loc('.branchRows li').first().waitFor()
  await screenshot('branches')
  await page.keyboard.press('Escape')
  await loc('#overlay').waitFor({state:'hidden'})
  await loc('.workspaceNav [data-rv=commits]').click()
  await loc('.rv-summary').waitFor()
  await screenshot('commits')
  assert.deepEqual(await measure('commits'),positions)
  await assemblies.click()
  await loc('#assemblyWorkspace[open]').waitFor()
  assert.equal(await loc('#branch').innerText(),'origin/develop')
  assert.equal(await loc('#reviews').isVisible(),false)
  await loc('#pulls').click()
  await loc('.rv-summary').waitFor()
  await page.keyboard.press('Alt+6')
  await loc('#assemblyWorkspace[open]').waitFor()
  await loc('.workspaceNav [data-rv=close]').click()
  await loc('#reviews').waitFor({state:'hidden'})
  assert.deepEqual(await measure('close'),positions)
  await page.evaluate(()=>{
    document.querySelector('.projectPicker strong').textContent='studio-starfield-project-international'
    document.querySelector('#branch').textContent='feature/daily-rewards-and-new-missions'
    document.querySelector('#pulls').dataset.open='100+'
    const back=document.querySelector('#reviewBack')
    back.textContent='← origin/develop'
    back.hidden=false
  })
  await measure('close')
  await page.reload()
  await loc('#code .line').first().waitFor()
  await loc('#pulls').click()
  await loc('.rv-summary').waitFor()
  const before=await loc('.rv-number').innerText()
  await loc('#branchesButton').click()
  const make=loc('.branchRows li').filter({hasText:'feature/rewards'}).locator('[data-branch-action=default]')
  await make.click()
  await loc('[data-cancel]').click()
  assert.equal(chosen,undefined)
  await make.click()
  await loc('[data-apply]').click()
  await loc('.branchNotice').filter({hasText:'Default changed'}).waitFor()
  assert.equal(await page.evaluate(()=>window.savedBranch),'feature/rewards')
  await page.keyboard.press('Escape')
  await loc('#reviews .branchReady').filter({hasText:updated.slice(0,8)}).waitFor({timeout:8000})
  assert.equal(await loc('.rv-number').innerText(),before)
  assert.equal(await loc('#branch').innerText(),'origin/develop')
  if(process.env.CODEATLAS_NAV_PREVIEW)await page.screenshot({path:process.env.CODEATLAS_NAV_PREVIEW+'update.png',clip:{x:0,y:0,width:1330,height:235}})
  await loc('.branchReady button').click()
  await loc('#branch').filter({hasText:'feature/rewards'}).waitFor()
  await loc('#reviews').waitFor({state:'hidden'})
  console.log('PASS fetch, cancel, save default, uninterrupted review and explicit update')
  preview=true
  const beforePreview=graphRequests
  await page.goto(base+'/?workspace=unity#assemblies=Combat.Core')
  await loc('#code .line').first().waitFor()
  await loc('.workspaceNav [data-rv=assemblies]:disabled').waitFor()
  assert.equal(graphRequests,beforePreview)
  preview=false
  await loc('#assemblyWorkspace[open]').waitFor()
  await loc('#assemblyBrowser .selection h2').filter({hasText:'Combat.Core'}).waitFor()
  assert.equal(graphRequests,beforePreview+1)
  assert.equal(new URLSearchParams(new URL(page.url()).hash.slice(1)).get('assemblies'),'Combat.Core')
  await loc('#assemblyBrowser [data-op=warnings]').click()
  await loc('#assemblyBrowser details.notice[open]').waitFor()
  assert.match(await loc('#assemblyBrowser .links').textContent(),/Input \(unresolved\)/)
  await loc('#assemblyBrowser [data-op=open]').click()
  await loc('#tabs .active').filter({hasText:'Game.asmdef'}).waitFor()
  assert.equal(await loc('#assemblyWorkspace').isVisible(),false)
  assert.equal(await loc('.workspaceNav').count(),1)
  assert(!new URLSearchParams(new URL(page.url()).hash.slice(1)).has('assemblies'))
  console.log('PASS deep link after indexing, draft guard, warnings and Open .asmdef in Code')
  assert.deepEqual(errors,[])
  await page.close()
  console.log('PASS stable project, code branch and tabs across Code, Pull requests and Commits')
}
