import {androidStatus} from './android.mjs'
import {taskDialog} from '../tasks/dialog.mjs'
import {observer} from './observations.mjs'
import {join} from 'node:path'
import {STATE_DIR} from '../infrastructure/config.mjs'
import {serviceTrend} from '../infrastructure/observability/system.mjs'
import {deliveryTrend} from '../infrastructure/storage/state.mjs'
import {directory} from '../core/nodes/directory.mjs'
import {linkHealth,diagnostics,startLinks} from '../core/nodes/link-health.mjs'

// Only the device hub owns SSH sessions, polling and persistent indexes.
// Never authorize a request using the conversation process's status projection.
export function deviceService(gateway,session,epoch,stats,hub){
  const dir=join(STATE_DIR,'voice')
  const pool={call:session,status:()=>[...new Set(gateway.routes.map(x=>x.device))].map(role=>({
    role,transport:'ssh',sessions:gateway.sessions.includes(role),engines:gateway.engineHealth(role),
    ...gateway.health.get(role),agent:gateway.agentStatus?.(role)
  }))}
  const nodes=directory(pool,{dir,epoch})
  const trend=serviceTrend(dir)
  const health=diagnostics(gateway,nodes,stats)
  const stopAgent=process.env.HER_OFFLINE==='1'?null:gateway.startAgent?.()
  const stop=process.env.HER_OFFLINE==='1'?()=>stats.flush():startLinks(gateway,nodes,stats)
  const android=androidStatus()
  let observerErrors=0
  let backgroundReads=0,interactive=0
  function check(fence){if((epoch()??0)!==fence)throw Error('stale')}
  const methods={
    deviceStatus:([phone]=[])=>{android.observe(phone);return nodes.status()},
    deviceTrend:()=>trend(),
    deviceReport:()=>{
      let deliveries=[]
      try{deliveries=deliveryTrend()}catch{}
      return {linkTrend:stats.metrics?.report(),android:hub?.report()??android.snapshot(),observerErrors,links:health.snapshot(),deliveries,devices:nodes.status(),protocol:2}
    },
    deviceProbe:([role])=>health.probe(role),
    displayMetric:([live])=>stats.record('android','display',live?'ok':'offline',0),
    directory:async([fence,op,args],{signal,event})=>{
      check(fence)
      const role=['queueCheck','receipt','receipts','activate'].includes(op)?nodes.registeredOwner(args[0]):undefined
      if(op==='queueCheck'&&args[3]===true){
        if(args[2]!==false||interactive||backgroundReads>=2||!role||!nodes.status().some(n=>n.role===role&&n.capabilities.agent))return
        backgroundReads++
        try{
          const result=await gateway.queueCheck(args[0],args[1],false,role)
          check(fence)
          return result
        }finally{backgroundReads--}
      }
      if(op==='receipt'||op==='receipts'||op==='queueCheck'||op==='activate'){
        if(!role)return
        const state=await gateway[op]?.(...args.slice(0,op==='queueCheck'?3:2),role)
        check(fence)
        return state
      }
      if(!['discover','page','apply','watch'].includes(op))throw Error('denied')
      if(op==='discover'&&args[0]?.browse&&args[0]?.paired)gateway.warm?.()
      if(op==='watch')return nodes.watch(args[0],args[1],event,signal,args[2])
      if(op==='apply')args.push({signal,deadline:Date.now()+8000})
      const background=op==='page'&&(args[3]===true||args[3]==='pinned')
      if(args[3]==='pinned'&&backgroundReads)throw Error('busy')
      if(background&&(backgroundReads>=2||interactive))throw Error('busy')
      if(background)backgroundReads++
      else interactive++
      try{
        const result=await nodes[op](...args)
        check(fence)
        return result
      }finally{
        if(background)backgroundReads--
        else interactive--
      }
    }
  }
  const enabled=process.env.HER_OFFLINE!=='1'&&process.env.HER_SERVICE_ROLE==='devices'
  const read=(op,args)=>methods.directory([epoch()??0,op,args],{})
  const stream={
    page:id=>read('page',[id,undefined,undefined,true]),
    receipts:(id,keys)=>nodes.status().some(n=>n.capabilities.agent)?read('receipts',[id,keys]):[],
    queueCheck:(id,key)=>read('queueCheck',[id,key,false,true]),
    recovery:()=>nodes.status().map(n=>[n.role,n.capabilities.agent,n.agent?.reconnects].join('/')).join(',')
  }
  const monitor=enabled?taskDialog({epoch,stream,observations:observer()}):null
  const timer=process.env.HER_OFFLINE==='1'?null:setInterval(()=>{
    void nodes.recover().catch(()=>{})
    void monitor?.recover().catch(()=>observerErrors++)
  },5000).unref()
  return {methods,close(){clearInterval(timer);monitor?.close();stopAgent?.();stop()}}
}
export function deviceStats(){return linkHealth(join(STATE_DIR,'voice'))}
