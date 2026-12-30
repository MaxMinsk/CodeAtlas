import assert from 'node:assert/strict'

export async function testLocalImpact(p){
  const viewport=p.viewportSize()
  const root=p.locator('#localReview')
  const button=root.locator('[data-impact]')
  const indexed=root.getByRole('button',{name:'Indexed · Show indexing summary'})
  const summary=root.locator('#lc-index-details')
  const report=root.locator('.lc-analysis[open]')
  const ready=root.getByRole('button',{name:/^Open Impact/})
  const retry=root.getByRole('button',{name:/^Retry Impact/})
  const indexing=root.getByRole('button',{name:/^Impact .*78% overall .*References 15\/40 files/})
  const row=root.locator('.lc-diff .rd-row.rd-add').first()
  await p.locator('#indexed').click()
  const stats=p.locator('#liveStats')
  await stats.getByText('2 files reindexed · 0 reused').waitFor({timeout:30000})
  assert.match(await stats.innerText(),/Cache disabled/)
  await p.keyboard.press('Escape')
  const positions=async pending=>{
    const samples=[]
    for(const width of [1024,1280,1440]){
      await p.setViewportSize({width,height:760})
      if(pending)assert.equal(await root.locator('.lc-index').isVisible(),width!==1024)
      assert.equal(await indexed.isVisible(),!pending)
      if(!pending){
        await indexed.click()
        await summary.waitFor()
        const text=await summary.innerText()
        assert.match(text,/Indexing summary/)
        assert.match(text,/Read local edits/)
        assert.match(text,/\d+ (ms|s)\b/)
        assert.match(text,/Cache disabled|Memory cache hit/)
        assert.match(text,/Memory cache hit/.test(text)?/0 files reindexed · 3 reused/:/3 files reindexed · 0 reused/)
        const box=await summary.boundingBox()
        assert(box.x>=0&&box.x+box.width<=width)
      }
      samples.push(...await root.evaluate(el=>['.lc-diff .rd-row.rd-add .rd-code','[data-rv=viewed]']
        .map(selector=>el.querySelector(selector).getBoundingClientRect().top)))
      if(!pending){
        await p.keyboard.press('Escape')
        await summary.waitFor({state:'hidden'})
        assert(await row.isVisible())
      }
    }
    return samples
  }
  let hold=Promise.withResolvers(),fail='',requests=0
  // Hold Git's context independently. Its expand control can also appear
  // above the first added line after the patch is already readable.
  const context=Promise.withResolvers()
  const pauseContext=async route=>{
    const req=route.request().postDataJSON()
    if(req.action==='file'&&req.full)await context.promise
    await route.continue()
  }
  await p.route('**/api/local',pauseContext)
  const route='**/api/local/graph'
  await p.route(route,async request=>{
    const req=request.request().postDataJSON()
    if(req.action==='prepare')await hold.promise
    if(req.action==='impact')requests++
    if(req.action===fail){
      fail=''
      return request.fulfill({status:422,json:{error:'Test failure'}})
    }
    if(req.action==='progress'){
      assert.match(req.progressId,/^[0-9a-f]{32}$/)
      return request.fulfill({json:{phase:'Local edits',stage:'References',done:15,total:40,percent:78}})
    }
    await request.continue()
  })
  await p.locator('.workspaceNav [data-rv=local]').click()
  await row.waitFor()
  for(const flow of ['all','single']){
    if(flow==='single'){
      await root.locator('[data-flow=single]').click()
      await root.locator('.lc-diff.rd-host .rd-file-path').waitFor()
      hold=Promise.withResolvers()
      await root.locator('[data-reload]').click()
    }
    await indexing.waitFor({timeout:15000})
    await row.waitFor()
    const before=await positions(true)
    if(flow==='all'){
      context.resolve()
      await root.locator('[title^="Show previous"]').first().waitFor()
      await p.unroute('**/api/local',pauseContext)
    }
    hold.resolve()
    await root.locator('.lc-diff .rd-symbol').first().waitFor({timeout:30000})
    const after=await positions(false)
    for(const [i,top] of before.entries())
      assert(Math.abs(top-after[i])<=1,flow+' sample '+i+' shifted from '+top+' to '+after[i])
  }
  await p.setViewportSize(viewport)
  await root.locator('[data-flow=all]').click()
  await root.locator('.rv-active-file .rd-file-path').waitFor()
  hold=Promise.withResolvers()
  await root.locator('[data-reload]').click()
  await indexing.waitFor({timeout:15000})
  const firstDiff=root.locator('[data-slot="0"]')
  await firstDiff.locator('[title^="Show previous"]').first().click()
  await firstDiff.locator('.sd-extra').filter({hasText:'namespace Starfall'}).waitFor()
  await firstDiff.locator('[title^="Show next"]').last().click()
  await firstDiff.locator('.sd-extra').filter({hasText:'Tail 10'}).waitFor()
  await root.locator('.rv-active-file .rd-comment-action').click()
  const draft=root.locator('.rd-input')
  await draft.fill('Check')
  await button.click()
  assert.match(await button.getAttribute('aria-label'),/available here/)
  await p.keyboard.type(' the multiplier')
  hold.resolve()
  await ready.waitFor({timeout:30000})
  assert.equal(await report.count(),0)
  assert(await draft.evaluate(el=>el===document.activeElement))
  assert.equal(await draft.inputValue(),'Check the multiplier')
  await root.locator('.rd-cancel').click()
  await ready.click()
  await report.locator('[data-group=tests]').waitFor()
  assert.match(await report.innerText(),/does not run tests/)
  assert.equal(requests,1)
  await p.keyboard.press('Escape')

  // A new comparison drops the cached report. Both stages can be retried inline.
  const mode=root.getByLabel('Compare changes')
  await mode.selectOption('staged')
  await root.getByText('No changes in this view').waitFor()
  assert.equal(await ready.count(),0)
  assert.equal(await indexed.count(),0)
  assert(await button.isDisabled())
  fail='prepare'
  await mode.selectOption('all')
  await retry.waitFor()
  assert.equal(await ready.count(),0)
  assert.equal(await indexed.count(),0)
  fail='impact'
  await retry.click()
  await retry.waitFor()
  assert.equal(await report.count(),0)
  await retry.click()
  await ready.waitFor()
  await root.locator('.lc-diff .rd-symbol').first().waitFor()
  assert.equal(requests,3)
  await p.unroute(route)
}
