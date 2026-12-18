// Run from the repo root with node tests/semantic-comparer.mjs.
import {execFileSync} from 'node:child_process'
import {copyFileSync,mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

const cwd=mkdtempSync(join(tmpdir(),'CodeAtlas semantic comparison '))
try{
  for(const file of ['SemanticComparer.cs','CodeAtlas.csproj','global.json'])copyFileSync(file,join(cwd,file))
  copyFileSync('tests/semantic-comparer.cs.txt',join(cwd,'Program.cs'))
  execFileSync('dotnet',['run','-c','Release'],{cwd,stdio:'inherit'})
}finally{rmSync(cwd,{recursive:true,force:true,maxRetries:3})}
