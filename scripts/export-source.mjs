// Export a review copy locally. Use a tree object to omit the Git commit comment in ZIP metadata.
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs'
import {basename,join} from 'node:path'

const git=(...args)=>execFileSync('git',args,{encoding:'utf8'}).trim()
const commit=git('rev-parse','--verify','HEAD')
function assertClean(){
  if(git('status','--porcelain=v1','--untracked-files=normal')||git('rev-parse','HEAD')!==commit)
    throw Error('Export requires an unchanged, clean checkout. Review git status first.')
}
assertClean()
await import('../tests/repository-hygiene.mjs')
if(git('ls-tree','-r',commit).split('\n').some(line=>!/^100(?:644|755) blob /.test(line)))
  throw Error('Review symlinks and submodules before exporting.')
const tree=git('rev-parse',commit+'^{tree}')
const mtime=git('show','-s','--format=%ct',commit)
const zip=execFileSync('git',['archive','--format=zip','--prefix=CodeAtlas/','--mtime=@'+mtime,tree],
  {env:{...process.env,TZ:'UTC'},maxBuffer:128*1024*1024})
const digest=createHash('sha256').update(zip).digest('hex')
assertClean()

const folder=join('.atlas','public-audit')
mkdirSync(folder,{recursive:true})
const path=join(folder,'CodeAtlas-source-'+commit.slice(0,12)+'.zip')
function save(file,bytes){
  try {writeFileSync(file,bytes,{flag:'wx'})}
  catch(error){
    if(error.code!=='EEXIST'||!readFileSync(file).equals(bytes))throw error
  }
}
save(path,zip)
save(path+'.sha256',Buffer.from(digest+'  '+basename(path)+'\n'))
console.log('Review copy for '+commit+'\n'+path+'\nSHA-256 '+digest)
