// One bounded, versioned request per Unix connection. No automatic replay.
// This is a local capability: only the service uid can traverse the directory.
import {connect,createServer} from 'node:net'
import {join} from 'node:path'
import {chmodSync,statSync} from 'node:fs'
const persistent=method=>method==='phoneLink'||method==='phoneWatch'
const MAX=16*1024*1024
export const split=process.env.HER_SERVICES==='1'&&!!process.env.HER_EDGE_DIR&&(process.env.HER_OFFLINE!=='1'||process.env.HER_REHEARSAL==='1')
const endpoint=name=>join(process.env.HER_SOCKET_ROOT||'/run','her-'+name,'rpc')
function channel(socket,receive){
  let buf=''
  socket.setEncoding('utf8')
  socket.on('data',chunk=>{
    buf+=chunk
    try{
      let i
      while((i=buf.indexOf('\n'))>=0){
        if(i>MAX)throw Error()
        const msg=JSON.parse(buf.slice(0,i))
        buf=buf.slice(i+1)
        if(msg?.v!==1)throw Error()
        receive(msg)
      }
      if(buf.length>MAX)throw Error()
    }catch{socket.destroy()}
  })
  return frame=>{
    if(socket.destroyed||socket.writableEnded)return false
    try{
      const data=JSON.stringify({...frame,v:1})+'\n'
      if(data.length>MAX||socket.writableLength>MAX)throw Error()
      socket.write(data)
      return true
    }catch{socket.destroy();return false}
  }
}
const samples=new Map()
export function rpcHealth(role){
  const recent=(samples.get(role)??[]).filter(x=>Date.now()-x.at<300000)
  if(!recent.length)return
  const sorted=recent.map(x=>x.ms).sort((a,b)=>a-b)
  return {calls:recent.length,failed:recent.filter(x=>x.failed).length,p95:sorted[Math.ceil(sorted.length*.95)-1]}
}
export function request(name,method,args=[],{ms=method==='status'?2000:95000,signal,event,connected}={}){
  return new Promise((resolve,reject)=>{
    signal?.throwIfAborted()
    const socket=connect(endpoint(name))
    const start=performance.now()
    const sample=!persistent(method)&&['execution','memory','devices'].includes(name)&&method!=='claim'&&method!=='run'&&
      !(method==='session'&&args[1]?.operation==='watch')&&!(method==='directory'&&args[1]==='watch')
    let submitted=false
    let ended=false
    const abort=()=>finish(signal.reason??Error('cancelled'))
    const timer=persistent(method)?null:setTimeout(()=>finish(Object.assign(Error('service timeout'),{category:'timeout'})),ms)
    function finish(error,result){
      if(ended)return
      ended=true
      if(sample&&!signal?.aborted){
        const list=samples.get(name)??[]
        list.push({at:Date.now(),failed:!!error,ms:Math.ceil(performance.now()-start)})
        if(list.length>128)list.shift()
        samples.set(name,list)
      }
      clearTimeout(timer)
      signal?.removeEventListener('abort',abort)
      socket.destroy()
      if(error)reject(error)
      else resolve(result)
    }
    const write=channel(socket,msg=>{
      if(ended)return
      if(msg.type==='event')event?.(msg.value)
      else if(msg.type==='ok')finish(null,msg.value)
      else finish(Object.assign(Error(msg.reason||'service failed'),{category:msg.category,status:msg.status,code:msg.code,exitCode:msg.exitCode}))
    })
    socket.once('connect',()=>{
      if(ended)return
      submitted=write({method,args,ms})
      try{connected?.(value=>write({type:'control',value}))}catch{finish(Error('control failed'))}
    })
    socket.on('error',()=>socket.destroy())
    socket.once('close',()=>finish(Object.assign(Error(name+' unavailable'),{category:'offline',submitted})))
    signal?.addEventListener('abort',abort,{once:true})
  })
}
export function listen(name,handlers){
  const file=endpoint(name)
  const dir=statSync(join(file,'..'))
  if(dir.uid!==process.getuid()||(dir.mode&0o077))throw Error('private runtime directory required')
  const sockets=new Set()
  const server=createServer(socket=>{
    sockets.add(socket)
    const controller=new AbortController()
    let started=false,control
    socket.on('error',()=>socket.destroy())
    socket.on('close',()=>{sockets.delete(socket);controller.abort()})
    socket.setTimeout(5000,()=>socket.destroy())
    const write=channel(socket,msg=>{
      if(started){
        if(msg.type!=='control'||!control)return socket.destroy()
        control(msg.value)
        return
      }
      const {method,args,ms}=msg
      if(!Object.hasOwn(handlers,method)||!Array.isArray(args)||!Number.isSafeInteger(ms)||ms<1||ms>86400000)return socket.destroy()
      started=true
      socket.setTimeout(persistent(method)?0:ms+5000)
      const env={signal:controller.signal,event:value=>write({type:'event',value}),control:fn=>{control=fn}}
      const invoke=async()=>handlers[method](args,env)
      invoke().then(value=>write({type:'ok',value}),e=>{
        const reason=['stale','offline','worker-timeout','transport','worker-exit','invalid-response','denied','already submitted'].includes(e?.message)?e.message:'service failed'
        write({type:'error',reason,category:e?.category,status:e?.status,code:e?.code,exitCode:e?.exitCode})
      }).finally(()=>socket.end())
    })
  })
  server.maxConnections=80
  server.listen(file,()=>chmodSync(file,0o600))
  return {server,close(){server.close();for(const socket of sockets)socket.destroy()}}
}
