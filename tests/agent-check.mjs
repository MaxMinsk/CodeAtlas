// Verify the combined report on a committed range, including stale consumers.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {join} from 'node:path'
import {unityFixture} from './unity-fixture.mjs'
import {checkTable} from './agent-table.mjs'

const atlas=process.argv[2]??'bin/Release/net10.0/CodeAtlas.dll'
const {repo,git,write,commit,close}=unityFixture(atlas)
try{
  git('init','-q','-b','develop')
  const api='class Rules { public void Set(int value){} public void Set(string text){} }\n'
  write('Rules.cs',api)
  write('Calls.cs',[
    'class TestAttribute : System.Attribute {}',
    'class Calls {',
    '  [Test] public void Number() => new Rules().Set(1);',
    '  [Test] public void Text() => new Rules().Set("a");',
    '}'
  ].join('\n'))
  write('Layout.cs','class Layout { void One(){} void Two(){} }\n')
  const base=commit('two overloads')
  write('Rules.cs',api.replace('public void Set(int value)','\n    public void Set(int value, bool force)'))
  write('Layout.cs','class Layout { void One() { } void Two() { } }\n')
  write('Invalid.cs','class Unfinished {')
  const head=commit('update a single overload without fixing its caller')
  const run=(...options)=>JSON.parse(execFileSync('dotnet',[atlas,'agent','check','--base',base,'--ref',head,
    '--repo',repo,'--plain','--cache-dir',join(repo,'..','cache'),...options],{encoding:'utf8',timeout:60000}))
  const {result}=run('--file','Rules.cs')
  assert.equal(result.symbols.items.length,1)
  const symbol=result.symbols.items[0]
  assert.match(symbol.signature,/bool force/)
  assert.match(symbol.oldSignature,/Set\(int value\)/)
  assert.equal(symbol.oldLine,1)
  assert.equal(symbol.line,2)
  assert.notEqual(symbol.column,symbol.oldColumn)
  assert(result.tests.items.some(x=>x.name==='Number'&&x.revision==='base'))
  assert(!result.callers.items.some(x=>x.name==='Text'))
  assert(result.summary.errors>result.summary.baseErrors)
  checkTable(run('--compact','--normalized'),run('--table'))
  const layout=run('--file','Layout.cs','--limit','1').result
  assert.equal(layout.changeCount,2)
  assert.equal(layout.summary.symbols,0)
  assert.equal(layout.changes.nextOffset,1)
  assert(layout.summary.hasMore)
  const last=run('--file','Layout.cs','--limit','1','--offset','1').result
  assert.equal(last.changes.nextOffset,null)
  assert(!last.summary.hasMore)
  assert.notDeepEqual(layout.changes.items,last.changes.items)
  const broken=run('--file','Invalid.cs').result
  assert.equal(broken.changes.items[0].kind,'unparsed')
  assert(broken.warnings.items.some(x=>x.includes('parse failed')))
  console.log('PASS combined check on overloads, old callers, format-only pages and invalid source')
}finally{close()}
