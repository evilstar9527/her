import {createHash,timingSafeEqual} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import https from 'node:https'

// Cloud endpoints never enroll devices. The paired installation is imported
// over the administration channel, separate from the public certificate.
export function credential(hash){
  if(!/^[a-f0-9]{64}$/.test(hash))throw Error('Missing device binding')
  const expected=Buffer.from(hash,'hex')
  return value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value)&&
    timingSafeEqual(expected,createHash('sha256').update(value).digest())
}
export function cloudEdge(dir,auth){
  const check=credential(readFileSync(join(dir,'history-client.sha256'),'utf8').trim())
  const server=https.createServer({
    cert:readFileSync(join(auth,'server.pem')),key:readFileSync(join(auth,'server.key')),
    minVersion:'TLSv1.2',handshakeTimeout:8000,headersTimeout:12000,requestTimeout:60000,
    maxHeaderSize:8192
  })
  server.maxConnections=96
  const allowed=req=>!req.headers.origin&&req.headers['x-companion-client']==='android'&&
    check(req.headers['x-companion-history'])
  return {server,allowed}
}
