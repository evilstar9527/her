import http from 'node:http'
import {connect} from 'node:net'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {cloudEdge} from '../core/cloud-edge.mjs'
import {STATE_DIR} from './config.mjs'

export const routed=process.env.HER_ROUTED==='1'
export const routePath=role=>join(process.env.HER_SOCKET_ROOT||'/run','her-'+role,'http')

// Authenticate before opening the private upstream. No pooling, redirects,
// retries, application state or request logging in this process.
export function route({server,allowed}){
  const headers=req=>Object.fromEntries(Object.entries(req.headers).filter(([k])=>
    k.startsWith('x-her-')||k.startsWith('x-companion-')&&k!=='x-companion-history'||
    ['content-type','content-length','accept','if-none-match','range','user-agent'].includes(k)))
  server.on('request',(req,res)=>{
    if(!allowed(req)||!req.url.startsWith('/')||['/transfer-test','/Companion.apk'].includes(req.url))
      return res.writeHead(403).end()
    const device=req.url==='/step'
    const upstream=http.request({socketPath:routePath(device?'devices':'conversation'),
      path:req.url,headers:{...headers(req),...(!device&&req.headers['x-companion-history']?{'x-companion-history':req.headers['x-companion-history']}:{})},method:req.method,agent:false},response=>{
      res.writeHead(response.statusCode,response.headers)
      response.on('error',()=>res.destroy())
      response.pipe(res)
    })
    upstream.on('error',()=>res.headersSent?res.destroy():res.writeHead(503).end())
    res.on('close',()=>upstream.destroy())
    req.on('error',()=>upstream.destroy())
    req.pipe(upstream)
  })
  server.on('upgrade',(req,socket,head)=>{
    if(!allowed(req)||req.method!=='GET'||!['/call','/actions'].includes(req.url)||
      req.headers.upgrade?.toLowerCase()!=='websocket'||req.headers['transfer-encoding']||
      req.headers['content-length']||!req.headers['sec-websocket-key'])return socket.destroy()
    const upstream=connect(routePath(req.url==='/actions'?'devices':'conversation'))
    for(const [a,b] of [[socket,upstream],[upstream,socket]]){
      a.on('error',()=>a.destroy())
      a.on('close',()=>b.destroy())
    }
    const fields={...headers(req),'sec-websocket-key':req.headers['sec-websocket-key'],
      'sec-websocket-version':req.headers['sec-websocket-version']}
    upstream.write(['GET '+req.url+' HTTP/1.1','Host: localhost','Connection: Upgrade','Upgrade: websocket',
      ...Object.entries(fields).map(([k,v])=>k+': '+v),'',''].join('\r\n'))
    if(head.length)upstream.write(head)
    upstream.pipe(socket)
    socket.pipe(upstream)
  })
  return server
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  const edge=cloudEdge(join(STATE_DIR,'voice'),process.env.HER_EDGE_DIR)
  route(edge).listen(443,'0.0.0.0')
}
