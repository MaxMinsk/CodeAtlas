import {randomInt} from 'node:crypto'
import {once} from 'node:events'
import {createServer} from 'node:net'

async function probe(port){
  const server=createServer().listen(port,'127.0.0.1')
  await once(server,'listening')
  try{
    return server.address().port
  }finally{
    await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()))
  }
}

// A successful TCP bind alone does not guarantee that fetch and Chromium
// accept the port. Keep the high range and release the probe before spawning.
export async function testPort(allocate=probe){
  for(let attempt=0;attempt<8;attempt++){
    // Some Windows hosts assign consecutive ports below 10080. After
    // one OS allocation, probe the same range as the desktop launcher.
    try{
      const port=await allocate(attempt===0?0:randomInt(20000,40000))
      if(port>=16384)return port
    }catch(error){
      if(error.code!=='EADDRINUSE'&&error.code!=='EACCES')throw error
    }
  }
  throw Error('Could not allocate a browser-compatible loopback port')
}
