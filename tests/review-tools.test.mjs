import test from 'node:test'
import assert from 'node:assert/strict'
import {collapseFile,defaultMasks,diffText} from '../wwwroot/review-tools.js'

test('review masks match basenames or full paths, without regex semantics',()=>{
  for(const name of ['A.cs.meta','Composer.lock','package-lock.json','View.G.cs','View.Generated.cs','UI.Designer.cs'])
    assert(collapseFile('Runtime/'+name,defaultMasks))
  assert(!collapseFile('Runtime/Logic.cs',defaultMasks))
  assert(!collapseFile('Runtime/Logic.cs',[]))
  assert(collapseFile('Runtime/A/B.cs',['runtime/*.cs']))
  assert(!collapseFile('Editor/Runtime/A/B.cs',['runtime/*.cs']))
  assert(collapseFile('folder/[demo]+x.txt',['[demo]+*.txt']))
  assert(!collapseFile('abc',['ab*bc']))
})

test('diff clipboard uses original patch and correct paths for each hunk',()=>{
  const file={path:'New.md',previousPath:'Old.md',patch:'@@ -1 +1 @@\r\n-a\r\n+b\r\n@@ -8 +8 @@\r\n-x\r\n+y\r\n\\ No newline at end of file'}
  const prefix='--- a/Old.md\n+++ b/New.md\n'
  assert.equal(diffText(file),prefix+file.patch.replaceAll('\r','')+'\n')
  assert.equal(diffText(file,0),prefix+'@@ -1 +1 @@\n-a\n+b\n')
  assert.equal(diffText(file,1),prefix+'@@ -8 +8 @@\n-x\n+y\n\\ No newline at end of file\n')
  assert.equal(diffText(file,2),undefined)
  assert.equal(diffText({...file,binary:true}),undefined)
  assert(diffText({...file,status:'added'}).startsWith('--- /dev/null\n'))
  assert(diffText({...file,status:'removed'}).includes('+++ /dev/null\n'))
})
