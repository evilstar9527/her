import {failedDelivery} from '../../shared/delivery.mjs'
import {deliveryOutcome} from '../nodes/session-provider.mjs'
import {request} from '../../infrastructure/wire.mjs'

export function remoteRun(m,send,call=request){
  const deadline=Date.now()+m.timeout
  let offset=0,control,stopped=false,ended=false,disconnected,attempts=0
  async function follow(){
    const attach=m.attach||attempts>0
    const payload=attach?{attach:true,id:m.id,area:m.area,device:m.device,engine:m.engine,...(m.phoneClaude?{phoneClaude:true}:{}),
      timeout:Math.max(1,deadline-Date.now()),offset}:m
    control=null
    try{
      const done=await call('devices','run',[payload],{
        ms:Math.min(86400000,payload.timeout+10000),
        connected(write){control=write;if(stopped)write('stop')},
        event(msg){
          if(ended)return
          if(msg.type==='event'){
            if(msg.seq!==offset+1)throw Error('stream gap')
            offset=msg.seq
            if(disconnected){send({type:'reconnected',ms:Date.now()-disconnected});disconnected=null}
          }
          send(msg)
        }
      })
      ended=true
      send(done)
    }catch{
      if(ended)return
      if(!attach&&stopped&&!control){ended=true;send({type:'done',code:1});return}
      if(!disconnected){disconnected=Date.now();send({type:'disconnected'})}
      if(Date.now()>=deadline||Date.now()-disconnected>75000||stopped){
        ended=true
        send({type:'done',code:1})
        return
      }
      attempts++
      setTimeout(follow,Math.min(3000,attempts*500)).unref()
    }
  }
  follow()
  return {stop(){stopped=true;control?.('stop')},
    input(request){
      if(!m.phoneClaude||ended||stopped||!control||disconnected)return {error:'stale'}
      return call('devices','claudeInput',[m.id,request],{ms:7000})
    }}
}

export function remoteGateway(local,record=()=>{}){
  const {health}=local,engines=new Map(),pending=new Map()
  function prepare(device,engine){
    const key=device+'/'+(engine??'')
    if(pending.has(key))return pending.get(key)
    const at=Date.now()
    let ready=false
    const p=request('devices','prepare',[device,engine],{ms:20000}).then(info=>{
      ready=true
      const {reachable,checkedAt,alternate}=info
      health.set(device,{...health.get(device),reachable,checkedAt,alternate,issue:undefined})
      if(!engine)record(device,'ssh','ok',Date.now()-at)
      record(device,'route',alternate?'alternate':'direct',Date.now()-at)
      return {device}
    }).catch(e=>{
      const issue=e.category==='offline'?'service':e.category==='runtime'?'runtime':e.category==='timeout'?'timeout':'ssh'
      if(!engine){
        health.set(device,{...health.get(device),reachable:issue==='runtime',issue,checkedAt:Date.now()})
        record(device,'ssh',issue==='runtime'?'ok':issue,Date.now()-at)
      }
      throw e
    }).finally(()=>{
      pending.delete(key)
      if(engine)engines.set(device,{...engines.get(device),[engine]:{ready,checkedAt:Date.now()}})
    })
    pending.set(key,p)
    return p
  }
  return {...local,prepare,engineHealth:device=>engines.get(device),
    start(machine,m,send){
      if(machine.device!==m.device)throw Error('denied')
      return remoteRun(m,send)
    },
    async call(device,{signal,notify,...req}){
      const at=Date.now(),scan=req.operation==='discover',write=req.operation==='execute',read=req.operation==='observe'
      try{
        const value=await request('devices','session',[device,req],{ms:req.operation==='watch'?3600000:scan?55000:read?45000:80000,signal,event:notify})
        if(scan){
          const issue=value.indexIssue??value.unavailable?.[0]
          if(value.firstIssue)record(device,'fallback',value.firstIssue,Date.now()-at)
          if(typeof value.alternate==='boolean')record(device,'route',value.alternate?'alternate':'direct',Date.now()-at)
          record(device,'directory',issue??'ok',Date.now()-at)
          health.set(device,{...health.get(device),reachable:true,issue:undefined,alternate:value.alternate,checkedAt:Date.now(),scanMs:Date.now()-at,
            directoryIssue:issue,unavailable:value.unavailable,screenLocked:value.screenLocked,screenAt:Date.now(),reused:value.unchanged?.length})
        }
        if(read)record(device,'observe',value?.unavailable?'unavailable':value?.missing?'missing':'ok',Date.now()-at)
        if(write)record(device,'delivery',deliveryOutcome(value),Date.now()-at)
        return value
      }catch(e){
        if(scan){
          const issue=['worker-timeout','transport','worker-exit','invalid-response','offline'].includes(e.message)?e.message:
            ['offline','ssh','runtime','timeout'].includes(e.category)?e.category:'scan'
          record(device,'directory',issue,Date.now()-at)
          health.set(device,{...health.get(device),directoryIssue:issue,scanMs:Date.now()-at})
        }
        if(read)record(device,'observe',e.category==='timeout'?'timeout':'unavailable',Date.now()-at)
        if(write&&e.submitted===false){
          record(device,'delivery','rejected',Date.now()-at)
          return failedDelivery(e)
        }
        if(write)record(device,'delivery',e.message==='stale'?'rejected':'unknown',Date.now()-at)
        throw e
      }
    }}
}
