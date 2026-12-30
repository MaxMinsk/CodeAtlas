import assert from 'node:assert/strict'

export async function testLocalResume(p,address,write){
  const root=p.locator('#localReview')
  const click=selector=>root.locator(selector).click()
  const file='Work.md',other='README.md'
  const text=Array.from({length:140},(_,i)=>'Review line '+(i+1)+'\n').join('')
  write(file,text)
  write(other,text)
  const active=(name,flow)=>root.locator((flow==='all'?'.rv-active-file':'.lc-diff.rd-host')+' .rd-file-path[title="'+name+'"]')
  const updated=root.locator('[data-rv=updated]')
  const current=root.locator('.lc-file[aria-current=true]')
  const waitAt=(name,top)=>p.waitForFunction(({name,top})=>{
    const diff=document.querySelector('.lc-diff')
    const slot=diff.querySelector('.rv-active-file')
    if((slot||diff).querySelector('.rd-file-path')?.title!==name)return false
    const y=slot?diff.scrollTop-slot.offsetTop:diff.querySelector('.rd-scroll').scrollTop
    return Math.abs(y-top)<3
  },{name,top})
  const response=(action,test)=>p.waitForResponse(r=>{
    if(!r.url().endsWith('/api/local'))return false
    const body=r.request().postDataJSON()
    return body?.action===action&&test(body)
  })
  await p.goto(address+'/?resume#local=all')
  await root.locator('.lc-file').first().waitFor()
  const count=await root.locator('.lc-file').count()
  for(const flow of ['all','single']){
    const top=flow==='all'?880:1260
    await click('[data-flow='+flow+']')
    await click('.lc-file[title="'+file+'"]')
    await active(file,flow).waitFor()
    const saved=response('review-save',body=>body.point.path===file&&body.point.top===top)
    await root.locator('.lc-diff').evaluate((diff,top)=>{
      const slot=diff.querySelector('.rv-active-file')
      if(slot)diff.scrollTop=slot.offsetTop+top
      else diff.querySelector('.rd-scroll').scrollTop=top
    },top)
    await waitAt(file,top)
    const mark=response('review-viewed',body=>body.path===file&&!!body.version)
    await click('[data-rv=viewed]')
    await click('[data-exit]')
    assert.equal((await mark).status(),200)
    assert.equal((await saved).status(),200)
    await p.locator('.workspaceNav [data-rv=local]').click()
    await waitAt(file,top)
    assert.equal(await root.locator('[data-rv=viewed]').getAttribute('aria-pressed'),'true')
    await click('[data-exit]')

    // Desktop may assign a new origin. Neither browser store is available.
    write(file,text+'Changed in '+flow+' review\n')
    await p.evaluate(()=>{sessionStorage.clear();localStorage.clear()})
    await p.goto(address+'/?'+flow+'#local=all')
    await waitAt(file,top)
    assert.equal(await updated.innerText(),'Updated · 1')
    assert.equal(await current.locator('.rv-updated').innerText(),'Updated')
    assert.equal(await root.locator('.rv-progress').innerText(),'0 of '+count+' viewed')
    await click('.lc-file[title="'+other+'"]')
    await active(other,flow).waitFor()
    await updated.click()
    await active(file,flow).waitFor()
    assert.equal(await root.locator('.lc-file').count(),1)
    const filter=root.getByLabel('Filter local files')
    await filter.fill(other)
    assert.equal(await root.locator('.lc-file').count(),0)
    assert(await root.locator('[data-rv=viewed]').isDisabled())
    await filter.fill('')
    await active(file,flow).waitFor()
    await updated.focus()
    await p.keyboard.press('v')
    await updated.waitFor({state:'hidden'})
    assert.equal(await root.locator('.rv-updated').count(),0)
    assert.equal(await root.locator('.lc-file').count(),count)
    assert.equal(await root.locator('.rv-progress').innerText(),'1 of '+count+' viewed')
    await click('[data-rv=viewed]')
  }
  // A deep link wins even if a different file was just saved.
  await click('[data-exit]')
  await p.goto(address+'/?linked#local=all&diff=README.md&diffLine=67')
  await root.locator('.rd-selected').filter({hasText:'Review line 67'}).waitFor()
  assert.equal(await current.getAttribute('title'),other)
  // HEAD and develop resolve to the same commit in this fixture. They are
  // still independent comparisons, including their viewed marks.
  await p.goto(address+'/?comparisons#local=branch&base=develop')
  await click('.lc-file[title="'+file+'"]')
  await active(file,'all').waitFor()
  await click('[data-rv=viewed]')
  const base=root.getByLabel('Base ref')
  await base.fill('HEAD')
  await base.press('Enter')
  await root.locator('.lc-file[aria-current=true]:not([title="'+file+'"])').waitFor()
  assert.equal(await root.locator('.rv-progress').innerText(),'0 of '+count+' viewed')
  await base.fill('develop')
  await base.press('Enter')
  await active(file,'all').waitFor()
  assert.equal(await root.locator('[data-rv=viewed]').getAttribute('aria-pressed'),'true')
  console.log('PASS local cold resume, updated filter and re-review in both modes, explicit links and separate bases')
}
