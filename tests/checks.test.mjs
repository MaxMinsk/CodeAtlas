import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {resolve} from 'node:path'
import test from 'node:test'
import {plan} from '../scripts/checks.mjs'

test('all CI profiles name real tests and schedule each suite once',()=>{
  for(const profile of ['quick','backend','desktop','smoke','browser']){
    const steps=plan(profile,[])
    const names=steps.map(s=>s.name)
    assert.equal(new Set(names).size,names.length)
    assert.deepEqual(names.filter(name=>name!=='build'),plan(profile,['--list']).map(s=>s.name))
    for(const step of steps){
      for(const path of step.args.filter(s=>s.endsWith('.mjs')))assert.ok(existsSync(path),path)
    }
  }
})

test('a subset builds the backend once before it is used',()=>{
  const tasks=plan('backend',['agent','branches','agent'])
  assert.deepEqual(tasks.map(t=>t.name),['build','agent','branches'])
  for(const step of tasks.slice(1))assert.equal(step.args.at(-1),resolve('.atlas/test-backend/CodeAtlas.dll'))
  assert.deepEqual(plan('backend',['unit']).map(t=>t.name),['unit'])
  const smoke=plan('smoke',['--dll','CodeAtlas.csproj'])
  assert.ok(smoke.every(t=>t.command===process.execPath))
  assert.deepEqual(smoke.filter(t=>t.args.length>1).map(t=>t.name),['review-return'])
  assert.ok(plan('quick',[])[0].args.includes('tests/checks.test.mjs'))
})

test('a supplied backend is passed as one argument and missing files are rejected',()=>{
  const [task]=plan('browser',['hover','--dll','CodeAtlas.csproj'])
  assert.deepEqual(task.args,['tests/hover.mjs',resolve('CodeAtlas.csproj')])
  assert.throws(()=>plan('desktop',['--dll','missing fixture.dll']),/not found/)
})

test('invalid selections fail before any suite starts',()=>{
  assert.throws(()=>plan('constructor',[]),/profile/)
  assert.throws(()=>plan('backend',['branches','../other']),/Unknown suite/)
  const result=spawnSync(process.execPath,['scripts/checks.mjs','quick','markdown','bogus'],{encoding:'utf8'})
  assert.equal(result.status,1)
  assert.match(result.stderr,/bogus/)
  assert.equal(result.stdout,'')
})

test('stop at the first failure and keep the partial CI timing report',t=>{
  const cwd=mkdtempSync(resolve(tmpdir(),'codeatlas checks '))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  mkdirSync(resolve(cwd,'tests'))
  writeFileSync(resolve(cwd,'tests/review-loading.mjs'),'process.exitCode=0')
  writeFileSync(resolve(cwd,'tests/review-files.mjs'),'process.exitCode=7')
  const summary=resolve(cwd,'summary.md')
  const result=spawnSync(process.execPath,[resolve('scripts/checks.mjs'),'smoke','review-loading','review-files','review-stream'],
    {cwd,encoding:'utf8',env:{...process.env,GITHUB_STEP_SUMMARY:summary}})
  assert.equal(result.status,7)
  assert.match(result.stderr,/Failed: review-files.*exit 7/)
  const report=readFileSync(summary,'utf8')
  assert.match(report,/\| review-loading \| PASS \| \d+\.\d s \|/)
  assert.match(report,/\| review-files \| FAIL \| \d+\.\d s \|/)
  assert.doesNotMatch(result.stdout+report,/review-stream/)
})
