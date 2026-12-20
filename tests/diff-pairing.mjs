import assert from 'node:assert/strict'
import test from 'node:test'
import {methodEdits, preparePairs, splitPairs} from '../wwwroot/diff-pairing.js'
import {patchModel,hasReviewLine,blameAddition} from '../wwwroot/diff-model.js'

test('patch model indexes old and new coordinates independently across hunks',()=>{
  const file={patch:['--- a/file','+++ b/file','@@ -1,2 +1 @@',' first','-removed',
    '@@ -10 +9,2 @@ method',' next','+added','\\ No newline at end of file'].join('\r\n')}
  const {rows,hunks,byLine,maxLine,firstNewLine,adds,removes}=patchModel(file)
  assert.deepEqual([hunks.length,maxLine,firstNewLine,adds,removes],[2,10,10,1,1])
  assert.equal(byLine.get('LEFT:10'),byLine.get('RIGHT:9'))
  assert.equal(byLine.get('RIGHT:10').text,'added')
  assert.equal(rows.at(-1).kind,'meta')
  assert.equal(hasReviewLine(file,2),false)
  assert.equal(hasReviewLine(file,9),true)
  assert.equal(blameAddition(file,'added'),10)
  assert.notEqual(patchModel(file).rows[0],rows[0])
})

test('patch model handles empty ranges, partial counts and ambiguous blame',()=>{
  const file={patch:'@@ -0,0 +1,2 @@\n+same\n+same\n+outside',additions:5}
  assert.equal(patchModel(file).adds,5)
  assert.equal(patchModel(file).byLine.size,2)
  assert.equal(blameAddition(file,'same'),undefined)
  assert.equal(blameAddition({patch:'@@ -0,0 +1 @@\n+a',truncated:true},'a'),undefined)
  assert.equal(patchModel({patch:'@@ -8 +7,0 @@\n-deleted'}).firstNewLine,undefined)
  assert.equal(patchModel(null).rows.length,0)
})

test('moved method edits use original coordinates on both sides and bound alignment work',()=>{
  const lines=['void F()', '{', '    var x = 1;', '    A();', '    B();', '    C();', '    D();', '    E();', '}']
  const before={start:20,lines}
  const after={start:98,lines:lines.with(2,'    var x = 2;').toSpliced(7,0,'    Added();')}
  const budget={cells:1000}
  assert.deepEqual(methodEdits({before,after:before},budget),[])
  const edits=methodEdits({before,after},budget)
  assert.equal(edits.filter(e=>e.kind==='gap').length,1)
  assert.deepEqual(edits.filter(e=>e.kind==='remove').map(e=>e.left),[22])
  assert.deepEqual(edits.filter(e=>e.kind==='add').map(e=>e.right),[100,105])
  assert.equal(methodEdits({before,after},{cells:10}),null)
})

function compare(before, after) {
  const removed = before.map(text => ({kind:'remove', text}))
  const added = after.map(text => ({kind:'add', text}))
  preparePairs([...removed, ...added])
  const pairs = [...splitPairs(removed, added)]
  const left = pairs.map(([a]) => a).filter(Boolean)
  const right = pairs.map(([, b]) => b).filter(Boolean)
  assert.equal(left.length, removed.length)
  assert.equal(right.length, added.length)
  removed.forEach((row, i) => assert.equal(left[i], row))
  added.forEach((row, i) => assert.equal(right[i], row))
  return pairs
}

function edits(row) {
  return (row.inline || []).map(([start, end]) => row.text.slice(start, end))
}

test('inserting or deleting lines does not shift subsequent replacements', () => {
  const a = ['Start();', 'int state = Seed();', 'Notify(state);']
  const b = ['Start();', 'Trace();', 'int state = Reload();', 'Notify(state);']
  for (const [left, right] of [[a,b], [b,a]]) {
    const pairs = compare(left, right)
    assert.deepEqual(pairs[1].map(row => row?.text), left === a ? [undefined,'Trace();'] : ['Trace();',undefined])
    assert.deepEqual(pairs[2].map(edits), left === a ? [['Seed'],['Reload']] : [['Reload'],['Seed']])
    assert.deepEqual(pairs[3].map(edits), [[],[]])
  }
})

test('token highlights preserve operators, Unicode and separated edits', () => {
  const pairs = compare(['if (now < expiry) return;', 'Save("🚀", путь, 10);', 'return a;', 'Send(a,b);'],
    ['if (now <= expiry) return;', 'Save("🚀", имя, 12);', 'return a + 2;', 'Send(a);'])
  assert.deepEqual(pairs.map(pair => pair.map(edits)), [
    [['<'],['<=']], [['путь','10'],['имя','12']], [[],[' + 2']], [[',b'],[]]
  ])
})

test('no pairing across context or hunk boundaries, even with no-newline markers', () => {
  const a = {kind:'remove', text:'Start(1);'}
  const b = {kind:'add', text:'Start(2);'}
  const c = {kind:'remove', text:'Start(3);'}
  const d = {kind:'add', text:'Start(4);'}
  preparePairs([a,{kind:'context'},b,{kind:'hunk'},c,{kind:'meta'},d])
  assert.equal(a.partner, undefined)
  assert.equal(b.inline, undefined)
  assert.equal(c.partner, d)
  assert.deepEqual(edits(c), ['3'])
  assert.deepEqual([...splitPairs([c], [])], [[c,null]])
})

test('huge and unrelated blocks keep a compact positional fallback', () => {
  const generated = Array.from({length:3000}, (_, i) => 'Log(' + i + ');')
  const pairs = compare(generated, ['First();',...generated])
  assert.equal(pairs.length, generated.length + 1)
  assert.equal(pairs[0][0].partner, undefined)
  assert.equal(compare(['x'.repeat(50000)], ['x'.repeat(50001)])[0][1].inline, undefined)
  assert.equal(compare(['abc'], ['xyz'])[0][1].inline, undefined)
  assert.equal(compare([], generated).length, generated.length)
  assert.equal(compare(generated, []).length, generated.length)
})
