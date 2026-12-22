import http from 'node:http'
import {randomUUID} from 'node:crypto'
import {createRequire} from 'node:module'
import {join} from 'node:path'
import {STATE_DIR} from '../infrastructure/config.mjs'
import {routePath} from '../infrastructure/ingress.mjs'
import {stepHandler} from '../tools/mobile/step-handler.mjs'
import {androidStatus,capabilities as checkedCapabilities} from './android.mjs'

// Own the physical connection. Execution can disconnect without dropping it.
// Retain only unacknowledged terminal reports for this socket, never commands.
export function phoneHub({record:metric,metrics:health},ws=createRequire(join(STATE_DIR,'voice/package.json'))('ws')){
  let disconnected=0
  const gateway=new ws.WebSocketServer({noServer:true,maxPayload:6400})
  const server=http.createServer()
  const android=androidStatus(),outbox=new Map(),steps=new Map()
  let phone,link,capabilities,seen=0,connectedAt=0,reconnects=0
  function report(){
    android.observe(phone?{...capabilities,online:true}:{online:false})
    return {...android.snapshot(),connectedAt,execution:!!link,reconnects,unconfirmed:outbox.size,steps:steps.size}
  }
  function finish(id,value={op:'pause'}){
    const step=steps.get(id)
    if(!step)return
    clearTimeout(step.timer)
    steps.delete(id)
    step.resolve(value)
  }
  function interrupt(){for(const id of steps.keys())finish(id)}
  function publish(frame){
    if(!link||!phone)return false
    return link.event({connection:phone.id,...frame})
  }
  function announce(){
    if(!publish({open:true}))return
    if(capabilities&&Date.now()-capabilities.at<135000)publish({packet:{capabilities}})
    for(const {packet} of outbox.values())publish({packet})
    phone.send('pages?')
    phone.send('health?')
  }
  function detach(current){
    if(!current||phone!==current)return
    publish({closed:true})
    disconnected=Date.now()
    health.count('drops')
    phone=capabilities=null
    outbox.clear()
    interrupt()
  }
  server.on('upgrade',(req,socket,head)=>{
    if(req.url!=='/actions'||req.headers.origin||req.headers['x-companion-client']!=='android')return socket.destroy()
    gateway.handleUpgrade(req,socket,head,current=>{
      if(phone){phone.terminate();detach(phone)}
      current.id=randomUUID()
      phone=current
      if(disconnected){
        reconnects++
        health.duration('reconnect',Date.now()-disconnected)
        disconnected=0
      }
      connectedAt=seen=Date.now()
      current.on('error',()=>current.terminate())
      current.on('close',()=>detach(current))
      current.on('ping',()=>{if(current===phone)seen=Date.now()})
      current.on('message',(data,binary)=>{
        if(current!==phone||binary)return
        seen=Date.now()
        try{
          const packet=JSON.parse(String(data))
          if(packet.capabilities){
            const next=checkedCapabilities(packet.capabilities,seen)
            if(!next)return
            if(next.displayState!=='sleeping'&&(!capabilities||next.display!==capabilities.display||next.displayState!==capabilities.displayState))
              metric?.('android','display',next.display?'ok':'offline',0)
            packet.capabilities=capabilities=next
          }
          if(packet.id&&typeof packet.message==='string'){
            if(outbox.size>=256&&!outbox.has(packet.id))return current.terminate()
            if(!/^[a-f0-9-]{36}$/.test(packet.id)||packet.message.length>500)return
            if(packet.token!=null&&!/^[a-f0-9-]{36}$/.test(packet.token))return
            const prior=outbox.get(packet.id)
            if(prior&&prior.packet.token===packet.token)return
            outbox.set(packet.id,{packet,at:seen})
          }
          publish({packet})
        }catch{current.terminate()}
      })
      announce()
    })
  })
  const step=stepHandler(body=>new Promise(resolve=>{
    if(!phone||!link||steps.size>=12)return resolve({op:'pause'})
    const id=randomUUID()
    steps.set(id,{resolve,timer:setTimeout(()=>finish(id),29000)})
    if(!publish({step:id,body}))finish(id)
  }))
  server.on('request',(req,res)=>{
    if(req.method!=='POST'||req.url!=='/step')return res.writeHead(404).end()
    step(req,res)
  })
  server.listen(routePath('devices'))
  const timer=setInterval(()=>{if(phone&&Date.now()-seen>110000)phone.terminate()},30000).unref()
  function subscribe(_,io){
    if(link||io.signal.aborted)throw Error('offline')
    link=io
    io.control(frame=>{
      if(link!==io||!phone||frame?.connection!==phone.id)return
      if(frame.step)return finish(frame.step,frame.result)
      if(frame.disconnect)return phone.terminate()
      const text=frame.send
      if(typeof text!=='string'||phone.readyState!==1)return
      if(text.startsWith('receipt:')){
        const [,id,token]=text.split(':')
        const item=outbox.get(id)
        if(!item||item.packet.token!==token)return
        outbox.delete(id)
        health.duration('ack',Date.now()-item.at)
        if(item.packet.at&&item.at-item.packet.at>=7200000)health.count('late')
      }
      phone.send(text)
    })
    announce()
    return new Promise(resolve=>io.signal.addEventListener('abort',()=>{
      if(link===io){link=null;interrupt()}
      resolve()
    },{once:true}))
  }
  return {subscribe,report,close(){clearInterval(timer);phone?.terminate();interrupt();server.close();gateway.close()}}
}
