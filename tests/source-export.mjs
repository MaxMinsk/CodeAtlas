import assert from 'node:assert/strict'
import {execFileSync,spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'

const repo=mkdtempSync(join(tmpdir(),'codeatlas-export-'))
const git=(...args)=>execFileSync('git',args,{cwd:repo,encoding:'utf8'}).trim()
const put=(name,text)=>writeFileSync(join(repo,name),text)
const commit=()=>{
  git('add','.')
  git('-c','user.name=Starfall','-c','user.email=tests@example.invalid','commit','-qm','Fixture')
  return git('rev-parse','HEAD')
}
function run(problem){
  const r=spawnSync(process.execPath,[resolve('scripts/export-source.mjs')],{cwd:repo,encoding:'utf8'})
  if(problem){
    assert.notEqual(r.status,0)
    assert.match(r.stderr,problem)
  }else assert.equal(r.status,0,r.stderr)
}

try {
  git('init','-q')
  put('.gitignore','.atlas/\n.env\n')
  put('.env','ignored demo input')
  put('Guide.md','# Getting started\n')
  put('README.md','[Guide](guide.md#wrong)\n')
  commit()
  run(/missing local link/)
  put('README.md','[Guide](Guide.md#wrong)\n')
  commit()
  run(/missing section/)
  put('README.md','[Guide](Guide.md#getting-started)\n')
  run(/clean checkout/)
  const id=commit()
  run()
  const relative='.atlas/public-audit/CodeAtlas-source-'+id.slice(0,12)+'.zip'
  const bytes=readFileSync(join(repo,relative))
  assert(!bytes.includes(id),'Unexpected Git commit comment')
  assert(!bytes.includes('CodeAtlas/.env'))
  assert(bytes.includes('CodeAtlas/Guide.md'))
  assert.equal(readFileSync(join(repo,relative+'.sha256'),'utf8').split(' ')[0],
    createHash('sha256').update(bytes).digest('hex'))
  run()
  put(relative,'prior review copy')
  run(/EEXIST/)
  assert.equal(readFileSync(join(repo,relative),'utf8'),'prior review copy')
  console.log('PASS clean export, checksum, history omission, path case, anchors and overwrite protection')
} finally {
  rmSync(repo,{recursive:true,force:true})
}
