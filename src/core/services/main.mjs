import {validateService} from '../../shared/services.mjs'
import {listen} from '../../infrastructure/wire.mjs'
import {once} from 'node:events'
const name=process.argv[2]
if(!process.env.HER_EDGE_DIR||process.env.HER_SERVICES==='1')throw Error('invalid service environment')
process.env.HER_SERVICE_ROLE=name
const service=name==='memory'?(await import('../../memory/service.mjs')).memoryService({schedule:process.env.HER_REHEARSAL!=='1'}):
  name==='devices'?(await import('../../devices/service.mjs')).deviceHub():
  name==='execution'?(await import('../../execution/service.mjs')).executor():null
if(!service)throw Error('invalid service')
const handlers=validateService(name,service.methods)
const inflight=new Set()
const rpc={}
for(const [key,fn] of Object.entries(handlers)){
  if(key==='status'){
    rpc.status=(args)=>({...fn(args),role:name,inflight:inflight.size})
    continue
  }
  rpc[key]=async(args,io)=>{
    // Subscriptions are resumable. Do not treat them as in-flight mutations.
    const streaming=key==='phoneLink'||key==='phoneWatch'||key==='claim'||(key==='session'&&args[1]?.operation==='watch')||(key==='directory'&&args[1]==='watch')
    if(!streaming)inflight.add(io)
    try{return await fn(args,io)}finally{inflight.delete(io)}
  }
}
const socket=listen(name,rpc)
await once(socket.server,'listening')
console.log(name+' ready')
let closing=false
function close(){
  if(closing)return
  closing=true
  socket.close()
  service.close()
  // Let child exit callbacks and IPC flush before the bounded shutdown.
  setTimeout(()=>process.exit(0),3000).unref()
}
process.once('SIGTERM',close)
process.once('SIGINT',close)
