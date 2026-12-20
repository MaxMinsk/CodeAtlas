// End-to-end hover and navigation on a local Git snapshot. Same Edge setup as review-context.mjs.
import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs'
import {createRequire} from 'node:module'
import {resolve,join,dirname} from 'node:path'
import {tmpdir} from 'node:os'
import {setTimeout as pause} from 'node:timers/promises'

const {chromium}=createRequire(resolve('.atlas/browser/package.json'))('playwright-core')
const root=mkdtempSync(join(tmpdir(),'CodeAtlas hover '))
const repo=join(root,'repo')
const write=(path,text)=>{
  mkdirSync(dirname(join(repo,path)),{recursive:true})
  writeFileSync(join(repo,path),text)
}
const source='docs/processes/on-call/roles/client/oncall.md'
const target='docs/teams/demo-blue/README.md'
write(source,`# Directory

| Product | Channel | Contact |
| --- | --- | --- |
| Starfall | [demo-blue](../../../../teams/demo-blue/README.md) | team |
| Starfall | [broken](../../../teams/demo-blue/README.md) | team |
| Starfall | [missing](../../../../../../private.md) | team |
| Starfall | [demo-green](https://example.org/demo-green?tab=team&lang=en#intro "Team channel") | team |
`)
write(target,'# Demo Blue\n\n[Source](/Sample.cs#L4-L5)')
write('Sample.cs',`using System.Linq;
class RunTools {
    static T Echo<T>(T input) => input;
    int Count => 5;
    string? Label;
    void Run(int[] scores) {
        var data = scores.Select(x => Echo(x.ToString())).ToArray();
        var more = scores.Select(x => Echo(x + Count)).ToList();
        var label = Label;
        Run(scores);
    }
}`)
const git=(...args)=>execFileSync('git',args,{cwd:repo,stdio:'pipe'})
git('init','-b','develop')
git('add','.')
git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','--no-gpg-sign','-m','Hover test')
const server=spawn('dotnet',[process.argv[2]||'bin/Release/net10.0/CodeAtlas.dll','--desktop','--offline',
  '--repo',repo,'--ref','develop','--cache-dir',join(root,'cache')],{windowsHide:true})
const closed=new Promise(done=>server.once('close',done))
let output='',base,browser
for(const stream of [server.stdout,server.stderr])stream.on('data',chunk=>output+=chunk)
try{
  for(let i=0;i<300&&!base;i++){base=/CODEATLAS_READY (http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1];if(!base)await pause(70)}
  assert(base,output)
  browser=await chromium.launch({executablePath:process.env.CODEATLAS_CHROMIUM||
    process.env['ProgramFiles(x86)']+'/Microsoft/Edge/Application/msedge.exe',headless:true})
  const page=await browser.newPage({viewport:{width:1170,height:770}})
  page.setDefaultTimeout(6500)
  const errors=[],requests=[]
  page.on('pageerror',error=>errors.push(error.message))
  page.on('request',req=>requests.push(new URL(req.url()).pathname))
  const at=s=>page.locator(s)
  const tip=at('#type-tip')
  await page.goto(base+'/#'+new URLSearchParams({file:source}))
  const link=name=>page.locator('.md-document a').filter({hasText:name})
  await link('demo-green').hover()
  assert.equal(await tip.locator('.link-destination').innerText(),'https://example.org/demo-green?tab=team&lang=en#intro')
  assert.match(await tip.innerText(),/Team channel/)
  assert.equal(await link('missing').getAttribute('href'),null)
  await link('broken').hover()
  assert.equal(await tip.locator('.link-destination').innerText(),'docs/processes/teams/demo-blue/README.md')
  await link('broken').click()
  await at('#toast').filter({hasText:'docs/processes/teams/demo-blue/README.md'}).waitFor()
  await link('demo-blue').hover()
  assert.equal(await tip.locator('.link-destination').innerText(),target)
  await link('demo-blue').click()
  await link('Source').hover()
  assert.equal(new URLSearchParams(new URL(page.url()).hash.slice(1)).get('file'),target)
  assert.equal(await tip.locator('.link-destination').innerText(),'Sample.cs#L4-L5')
  await link('Source').click({modifiers:['Control']})
  await at('#code .method[data-type-hint]').first().waitFor()
  console.log('PASS Markdown table links, exact relative paths, missing destination and line range')
  const hover=async(line,name,expected)=>{
    const token=at('#code [data-line="'+line+'"] [data-type-hint]').filter({hasText:new RegExp('^'+name+'$')}).first()
    await token.hover()
    assert.equal(await tip.locator('.type').innerText(),expected,name+' at '+line)
    return tip.innerText()
  }
  requests.length=0
  assert.match(await hover(7,'Select','IEnumerable<string>'),/Select/)
  await hover(8,'Select','IEnumerable<int>')
  await hover(7,'Echo','string')
  await hover(8,'Echo','int')
  await hover(7,'ToArray','string[]')
  await hover(7,'scores','int[]')
  await hover(7,'var','string[]')
  // In a nullable-enabled context C# declares a var reference local nullable.
  await hover(8,'more','List<int>?')
  await hover(8,'Count','int')
  await hover(9,'Label','string?')
  assert.match(await hover(10,'Run','void'),/Run\(int\[\] scores\)/)
  assert.match(await tip.locator('.type-signature').innerHTML(),/RunTools\.<span class="method">Run<\/span>/)
  assert.equal(requests.some(path=>path.includes('/symbol/')),false)
  await page.keyboard.press('Escape')
  await tip.waitFor({state:'detached'})
  assert.deepEqual(errors,[])
  console.log('PASS constructed methods, LINQ, nullable fields, parameters, properties, locals and var')
}finally{
  await browser?.close()
  server.stdin.end()
  await closed
  rmSync(root,{recursive:true,force:true,maxRetries:3})
}
