import assert from 'node:assert/strict'
import {inflateRawSync} from 'node:zlib'

export async function report(address){
  const response=await fetch(address+'/api/diagnostics.zip',{signal:AbortSignal.timeout(5000)})
  assert.equal(response.status,200)
  return unzip(Buffer.from(await response.arrayBuffer()))
}

export function unzip(buffer){
  const end=buffer.length-22
  assert.equal(buffer.readUInt32LE(end),0x06054b50)
  assert.equal(buffer.readUInt16LE(end+10),2)
  const center=buffer.readUInt32LE(end+16)
  assert.equal(buffer.readUInt32LE(center),0x02014b50)
  assert.equal(buffer.subarray(center+46,center+46+buffer.readUInt16LE(center+28)).toString('utf8'),'diagnostics.json')
  const header=buffer.readUInt32LE(center+42)
  assert.equal(buffer.readUInt32LE(header),0x04034b50)
  const data=header+30+buffer.readUInt16LE(header+26)+buffer.readUInt16LE(header+28)
  const bytes=buffer.subarray(data,data+buffer.readUInt32LE(center+20))
  const report=JSON.parse((buffer.readUInt16LE(center+10)===8?inflateRawSync(bytes):bytes).toString('utf8'))
  const next=center+46+buffer.readUInt16LE(center+28)+buffer.readUInt16LE(center+30)+buffer.readUInt16LE(center+32)
  assert.equal(buffer.subarray(next+46,next+46+buffer.readUInt16LE(next+28)).toString(),'summary.txt')
  const pos=buffer.readUInt32LE(next+42)
  const start=pos+30+buffer.readUInt16LE(pos+26)+buffer.readUInt16LE(pos+28)
  const content=buffer.subarray(start,start+buffer.readUInt32LE(next+20))
  assert.equal((buffer.readUInt16LE(next+10)===8?inflateRawSync(content):content).toString(),report.summary)
  return report
}
