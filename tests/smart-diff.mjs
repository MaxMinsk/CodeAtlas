// node tests/smart-diff.mjs [path/to/CodeAtlas.dll] • same browser setup as review-switch.mjs
import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {once} from 'node:events'
import {mkdirSync,mkdtempSync,rmSync,writeFileSync,readdirSync} from 'node:fs'
import {createRequire} from 'node:module'
import {createServer} from 'node:net'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'

const {chromium}=createRequire(resolve('.atlas/browser/package.json'))('playwright-core')
const temp=mkdtempSync(join(tmpdir(),'Atlas comparison '))
const repo=join(temp,'repo'), cache=join(temp,'cache')
const env={...Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key))),
  GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(temp,'gitconfig'),GIT_ALLOW_PROTOCOL:'file'}
mkdirSync(repo)
const git=(...args)=>execFileSync('git',args,{cwd:repo,env,encoding:'utf8',stdio:'pipe'}).trim()
function commit(next){
  const move=['    private void SaveState()', '    {','        _saved = true;', '    }','']
  const pad=n=>Array.from({length:12},(_,i)=>'    private int Slot'+n+'_'+i+' => '+i+';')
  const source=['public sealed class RewardClock','{','    private bool _saved;',...(next?[]:move),...pad(1),'',
    '    public void TryReset(int now, int expiresAt)','    {',
    ...Array.from({length:22},(_,i)=>'        now += '+(i+1)+';'),
    '        if (now '+(next?'<=':'<')+' expiresAt) return;',
    '        SaveState();','    }','',...pad(2),'',
    next?'    public int Count => 1;':'    public int Count=>1;', '',
    next?'    // New description':'    // Old description',
    '    public int Max => 99;', '', ...pad(3),'', ...(next?move:[]),'}','']
  writeFileSync(join(repo,'RewardClock.cs'),source.join('\n'))
  writeFileSync(join(repo,'Read me.md'),next?'new\n':'old\n')
  writeFileSync(join(repo,'Bad.cs'),next?'class Incomplete {\n':'class Complete {}\n')
  git('add','.')
  git('-c','user.name=Test','-c','user.email=fixture@example.invalid','commit','--no-gpg-sign','-qm',next?'Refine rewards':'Base')
  return git('rev-parse','HEAD')
}
let server,browser
const errors=[]
try {
  git('init','-b','develop')
  const parent=commit(false), sha=commit(true)
  const probe=createServer().listen(0,'127.0.0.1')
  await once(probe,'listening')
  const {port}=probe.address()
  await new Promise(done=>probe.close(done))
  const base='http://127.0.0.1:'+port
  const dll=process.argv[2]||'bin/Release/net10.0/CodeAtlas.dll'
  server=spawn('dotnet',[dll,'--repo',repo,'--port',String(port),'--offline','--cache-dir',cache],{env,windowsHide:true})
  server.stdout.resume()
  server.stderr.on('data',msg=>process.stderr.write(msg))
  for(let i=0;i<120;i++){
    if(server.exitCode!=null)throw Error('Server failed')
    try {if((await (await fetch(base+'/api/status')).json()).ready)break}catch{}
    await wait(150)
  }
  const path='RewardClock.cs'
  async function compare(name=path){
    const start=performance.now()
    const response=await fetch(base+'/api/review/compare?'+new URLSearchParams({sha,path:name,id:sha}))
    const data=await response.json()
    assert.equal(response.status,200,data.error)
    console.log(name,data.cache,Math.round(performance.now()-start)+'ms')
    return data
  }
  const data=await compare()
  assert.equal(data.cache,'miss')
  assert.equal(data.beforeSha,parent)
  assert.equal(data.afterSha,sha)
  assert.equal(data.analysis.parsed,true)
  assert(data.analysis.members.some(m=>m.moved&&m.name.includes('SaveState')))
  for(const kind of ['comments','format','modified'])assert(data.analysis.blockKinds.includes(kind),kind)
  const warm=await compare()
  assert.equal(warm.cache,'hit')
  assert.deepEqual(warm.analysis,data.analysis)
  const dir=join(cache,'review-comparisons')
  writeFileSync(join(dir,readdirSync(dir)[0]),'{')
  assert.equal((await compare()).cache,'miss')
  assert.equal((await compare('Read me.md')).analysis,null)
  assert.equal((await compare('Bad.cs')).analysis.parsed,false)
  browser=await chromium.launch({executablePath:process.env.CODEATLAS_CHROMIUM||
    process.env['ProgramFiles(x86)']+'/Microsoft/Edge/Application/msedge.exe',headless:true})
  const page=await browser.newPage({viewport:{width:1560,height:960}})
  page.on('pageerror',e=>errors.push(e.message))
  page.setDefaultTimeout(6000)
  const loc=s=>page.locator(s)
  await page.goto(base+'/#'+new URLSearchParams({commit:sha,diff:path}))
  await loc('.sd-methods:visible').waitFor()
  assert.equal(await loc('.rd-file-path').textContent(),path)
  assert.equal(await loc('.sd-tree .sd-entry').count(),4)
  assert.match(await loc('.rd-hunk').allTextContents().then(x=>x.join(' ')),/RewardClock.TryReset/)
  if(process.env.CODEATLAS_SMART_PREVIEW)await page.screenshot({path:'.atlas/smart-ui.png'})
  await loc('.sd-tools .sd-step').last().click()
  assert.equal(await loc('.rd-selected').count(),1)
  await loc('.sd-tools .sd-step').last().click()
  assert.match(await loc('.sd-count').textContent(),/^2 \//)
  await page.keyboard.press('Shift+F7')
  assert.match(await loc('.sd-count').textContent(),/^1 \//)
  await page.keyboard.press('F7')
  assert.match(await loc('.sd-count').textContent(),/^2 \//)
  await loc('.sd-filter').first().click()
  await loc('.sd-filter').last().click()
  assert.equal(await loc('.sd-hidden').count(),2)
  await loc('.rd-split-button').click()
  assert.equal(await loc('.sd-hidden:visible').count(),2)
  await loc('.sd-hidden').first().click()
  assert.equal(await loc('.sd-hidden').count(),1)
  await loc('.rd-right .rd-code').filter({hasText:'public int Count => 1;'}).waitFor()
  await loc('.sd-tree .sd-entry').filter({hasText:'TryReset'}).click()
  await loc('.rd-right .rd-code').filter({hasText:'now += 1;'}).waitFor()
  assert.equal(await loc('.rd-selected').count(),1)
  await loc('.sd-gap-bar button').filter({hasText:'Collapse'}).first().click()
  await loc('.sd-name').filter({hasText:'TryReset'}).click()
  await loc('.rd-right .rd-code').filter({hasText:'now += 1;'}).waitFor()
  await loc('.sd-extra .rd-symbol').filter({hasText:'now'}).first().waitFor()
  if(process.env.CODEATLAS_SMART_PREVIEW)await page.screenshot({path:'.atlas/smart-split.png'})
  await loc('.sd-scope button').filter({hasText:'To L'}).first().click()
  assert.match(await loc('.rd-selected').textContent(),/SaveState/)
  await loc('.rd-split-button').click()
  await loc('.rd-add .rd-code').filter({hasText:'public int Count => 1;'}).waitFor()
  await loc('.sd-hidden').click()
  assert.equal(await loc('.sd-hidden').count(),0)
  await loc('[data-rvfile]').filter({hasText:'Bad.cs'}).click()
  await loc('.sd-status').filter({hasText:'syntax errors'}).waitFor()
  assert(await loc('.rd-add').count())
  await loc('[data-rvfile]').filter({hasText:'Read me.md'}).click()
  await loc('.sd-status').filter({hasText:'Text diff'}).waitFor()
  assert.equal(await loc('.sd-filter').count(),0)
  assert.deepEqual(errors,[])
  console.log('PASS verified context, cache hit and repair, filters, navigation, moves, method expansion and plain diff fallback')
}finally{
  if(browser)await browser.close()
  if(server&&server.exitCode===null){const exit=once(server,'exit');server.kill();await exit}
  rmSync(temp,{recursive:true,force:true,maxRetries:4})
}
