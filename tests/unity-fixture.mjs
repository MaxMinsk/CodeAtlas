import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {mkdtempSync,mkdirSync,rmSync,realpathSync,writeFileSync} from 'node:fs'
import {testPort} from './loopback.mjs'
import {tmpdir} from 'node:os'
import {dirname,join} from 'node:path'
import {setTimeout as pause} from 'node:timers/promises'

export function unityFixture(atlas){
  const workspace=mkdtempSync(join(realpathSync(tmpdir()),'CodeAtlas Incremental '))
  const repo=join(workspace,'repo')
  mkdirSync(repo)
  const git=(...args)=>execFileSync('git',args,{cwd:repo,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim()

  function write(path,content){
    const file=join(repo,path)
    mkdirSync(dirname(file),{recursive:true})
    writeFileSync(file,typeof content==='string' ? content : JSON.stringify(content))
  }

  function commit(message){
    git('add','-A')
    git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','--no-gpg-sign','-qm',message)
    return git('rev-parse','HEAD')
  }

  function asmdef(name,references=[]){
    write('Assets/'+name+'/'+name+'.asmdef',{name,references,autoReferenced:false})
  }

  async function withServer(args,run,{dll=atlas,cache='cache'}={}){
    const port=String(await testPort())
    const child=spawn('dotnet',[dll,'--repo',repo,'--unity','--max-kib','2',
      '--port',port,'--cache-dir',join(workspace,cache),...args],{windowsHide:true})
    let log='', spawnError
    const exited=new Promise(resolve=>child.once('close',resolve))
    child.on('error',error=>{spawnError=error})
    for(const stream of [child.stdout,child.stderr]) stream.on('data',chunk=>{log+=chunk})
    const base='http://127.0.0.1:'+port+'/api/'
    async function get(route,query={}){
      const response=await fetch(base+route+'?'+new URLSearchParams(query),{signal:AbortSignal.timeout(5000)})
      assert.equal(response.status,200,route)
      return response.json()
    }
    async function ready(sha){
      for(let attempt=0;attempt<300;attempt++){
        if(spawnError) throw spawnError
        if(child.exitCode!==null || child.signalCode!==null) throw new Error('Server exited')
        let status
        try{status=await get('status',{details:true})}
        catch(error){
          if(error.cause?.code!=='ECONNREFUSED') throw error
        }
        if(status){
          assert(!status.stats.error,status.stats.error)
          if(status.ready && status.sha===sha && !status.stats.busy) return status
        }
        await pause(100)
      }
      throw new Error('Timed out waiting for '+sha)
    }
    try{
      return await run({get,ready,port,base})
    }catch(error){
      error.message+='\nServer log:\n'+log
      throw error
    }finally{
      if(child.exitCode===null && child.signalCode===null && !spawnError) child.kill()
      await exited
    }
  }
  const close=()=>rmSync(workspace,{recursive:true,force:true,maxRetries:3})
  return {git,repo,withServer,write,asmdef,commit,close}
}
