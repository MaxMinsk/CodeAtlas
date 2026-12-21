// Reproducible CLI size comparison. --raw prints complete synthetic replies as JSONL for tokenizers.
import assert from 'node:assert/strict'
import {checkTable} from './agent-table.mjs'
import {execFileSync} from 'node:child_process'
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'

const exe=resolve(process.argv[2]??'bin/Release/net10.0/CodeAtlas.dll')
const root=mkdtempSync(join(tmpdir(),'atlas-agent-size-'))
const repo=join(root,'example')
const env={...Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key))),
  GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(root,'gitconfig'),GIT_AUTHOR_NAME:'Agent',GIT_COMMITTER_NAME:'Agent',
  GIT_AUTHOR_EMAIL:'agent@example.invalid',GIT_COMMITTER_EMAIL:'agent@example.invalid',
  GIT_AUTHOR_DATE:'2026-01-01T00:00:00Z',GIT_COMMITTER_DATE:'2026-01-01T00:00:00Z'}
const invoke=(app,...args)=>execFileSync(app,args,{cwd:repo,env,encoding:'utf8',stdio:'pipe',timeout:60000}).trim()
const git=(...args)=>invoke('git',...args)
try{
  const folder=join(repo,'Assets','Features','Storage','Internal','Scripts')
  mkdirSync(folder,{recursive:true})
  git('init','-q','-b','develop')
  const methods=f=>Array.from({length:20},(_,i)=>'    '+f(i)).join('\n')
  const save=value=>{
    writeFileSync(join(folder,'Storage.cs'),'class Storage {\n'+methods(i=>'public static int Read'+i+'()=>'+value+';')+'\n}\n')
    git('add','.')
    git('commit','-qm','storage '+value)
  }
  writeFileSync(join(folder,'StorageTests.cs'),'class TestAttribute:System.Attribute {}\nclass StorageTests {\n'+
    methods(i=>'[Test] public void Check'+i+'(){ Storage.Read'+i+'(); }')+'\n}\n')
  save(1)
  save(2)
  let separate=0
  for(const query of [['changed-symbols'],['impact','--changed','--compact','--normalized'],['check','--compact','--normalized']]){
    const run=(...flags)=>invoke('dotnet',exe,'agent',...query,'--base','HEAD^','--ref','HEAD',
      '--plain','--cache-dir',join(root,'cache'),...flags)
    run() // warm cache
    const normal=run(),table=run('--table')
    const a=JSON.parse(normal),b=JSON.parse(table)
    checkTable(a,b)
    assert.equal(a.result.symbols.items.length,20)
    assert.equal(b.result.symbols.items.length,20)
    if(query[0]!=='changed-symbols')assert.equal(b.result.summary.tests,20)
    if(query[0]==='check')assert.equal(b.result.changes.items.length,20)
    const before=Buffer.byteLength(normal),after=Buffer.byteLength(table)
    if(query[0]==='check')assert(after<separate)
    else separate+=after
    assert(after<before*0.75,query[0]+' should save at least 25% on the repeated-path fixture')
    if(process.argv.includes('--raw'))console.log(normal+'\n'+table)
    else console.log(query.join(' '),before,'→',after,'UTF-8 bytes')
  }
}finally{
  rmSync(root,{recursive:true,force:true,maxRetries:3})
}
