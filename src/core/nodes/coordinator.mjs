import {split} from '../../infrastructure/wire.mjs'
import {remoteGateway} from '../services/remote.mjs'
import {bindDesktopInference} from '../../infrastructure/models/gateway.mjs'
import {recordContext} from '../../infrastructure/storage/state.mjs'
import {gatewaySSH,deviceRegistry} from './gateway-ssh.mjs'
import {randomUUID} from 'node:crypto'
import {createStreamParser,createCodexParser} from '../../tools/work/runner.mjs'
import {log} from '../../infrastructure/util.mjs'

export function coordinator({record=()=>{}}={}){
  let gateway
  const jobs=new Set()
  const load=device=>[...jobs].filter(j=>j.device===device&&j.started).length
  function status(){
    return [...new Set(gateway?.routes.map(r=>r.device))].map(role=>({
      role,routes:gateway.routes.filter(r=>r.device===role),transport:'ssh',active:load(role),waiting:[...jobs].filter(j=>j.device===role&&!j.started).length,
      engines:gateway.engineHealth?.(role),sessions:gateway.sessions?.includes(role)??false,...gateway.health?.get(role)
    }))
  }
  function pump(){
    for(const j of jobs){
      if(!j.machine||j.started||load(j.device)>=3)continue
      j.started=true
      j.dispatch()
    }
  }
  function run({attach,phoneClaude=attach?.phoneClaude,onPhase,engine,device,preferred,area,prompt,profile,managed,goal,choose,onRoute,system='',sessionId,resume,maxMs,onUpdate,onStop,readOnlySummary=false}){
    const id=attach?.id??randomUUID(),start=Date.now(),parser=engine==='codex'?createCodexParser():createStreamParser()
    const {promise,resolve}=Promise.withResolvers()
    const budget=maxMs>0?maxMs:3600000
    const timer=setTimeout(()=>stop('timeout'),budget)
    const matching=gateway?.routes.filter(r=>r.area===area&&r.engine===engine&&(!r.explicit||device===r.device))??[]
    preferred??=gateway?.preferred?.(area,engine)
    const sid=sessionId||resume
    const pinned=device||(sid?preferred:undefined)
    let handle,stopping,guard,stopAt,inputTurn
    const liveInput=phoneClaude===true&&engine==='claude'&&!readOnlySummary
    function finish(fields){
      if(!jobs.delete(job))return
      clearTimeout(timer)
      clearTimeout(guard)
      const res={...parser.state,elapsedMs:Date.now()-start,stderr:'',...fields}
      parser.finish?.(res)
      resolve(res)
      queueMicrotask(pump)
      record(res.uncertain?'remoteUnknown':res.stopReason?'remoteStopped':res.exitCode===0?'remoteDone':'remoteFailed',res.elapsedMs)
      if(stopping)record(res.stopReason?'stopConfirmed':'stopUnconfirmed',Date.now()-stopAt)
      if(attach)record(res.uncertain||res.spawnError?'attachLost':'attachFinished',res.elapsedMs)
    }
    const unknown=()=>finish({uncertain:true,exitCode:1,spawnError:'SSH 执行结果待核实，未重发。'})
    function stop(reason='stop'){
      if(!jobs.has(job)||stopping)return
      stopping=reason
      stopAt=Date.now()
      onStop?.(reason)
      if(!job.started)return attach?unknown():finish({stopReason:reason})
      guard=setTimeout(unknown,5500)
      try{handle?.stop()}catch{unknown()}
    }
    const job={dispatch(){
      const route=matching.find(r=>r.device===job.device)
      const machine=job.machine
      try{
        onPhase?.(attach?'reconnecting':'dispatching')
        record(attach?'attachReady':'dispatchReady',Date.now()-start)
        onRoute?.({...route,execution:attach??{id,device:route.device,engine,area,deadline:start+budget,...(liveInput?{phoneClaude:true}:{})}})
        log('任务路由 '+engine+' '+route.device+' SSH')
        handle=gateway.start(machine,{id,attach:!!attach,prompt,profile,managed,...(liveInput?{phoneClaude:true}:{}),area,engine,device:route.device,system,resume:sid||null,
          readOnly:readOnlySummary,timeout:Math.max(1,budget-(Date.now()-start))},msg=>{
          if(!jobs.has(job))return
          if(msg.type==='disconnected'){inputTurn=null;onPhase?.('reconnecting');record('remoteDisconnected');return}
          if(msg.type==='reconnected'){record('remoteReconnected',msg.ms);return}
          if(msg.type==='event'){
            onPhase?.('running')
            const ev=parser.feed(msg.line)
            if(liveInput&&ev?.type==='system'&&ev.subtype==='init')inputTurn=ev.inputTurn
            if(liveInput&&ev?.type==='result')inputTurn=null
            if(ev?.type==='her.usage'){
              recordContext('codex',ev.usage,null,id+':'+msg.seq,{workspace:area,run:id})
              return
            }
            if(ev?.type==='assistant'&&ev.message?.usage&&!ev.parent_tool_use_id){
              const u=ev.message.usage
              recordContext('claude',{input_tokens:u.input_tokens+(u.cache_read_input_tokens||0)+(u.cache_creation_input_tokens||0),
                cached_input_tokens:u.cache_read_input_tokens,output_tokens:u.output_tokens},null,id+':'+(ev.message.id||msg.seq),{workspace:area,run:id})
            }
            if(ev)onUpdate?.(parser.state,ev)
          }else if(msg.type==='done'){
            if(msg.stopped)finish({stopReason:stopping||'stopped'})
            else if(msg.code===0)finish({exitCode:0})
            else unknown()
          }
        })
        if(attach?.stopRequested)stop('stopped')
      }catch{unknown()}
    }}
    jobs.add(job)
    async function select(){
      if(attach&&(!/^[a-f0-9-]{36}$/i.test(id)||!device||attach.device!==device||attach.engine!==engine||attach.area!==area))return unknown()
      if(!matching.length||pinned&&!matching.some(r=>r.device===pinned)||sid&&(!pinned||!/^[a-f0-9-]{36}$/i.test(sid)))
        return finish({spawnError:'没有匹配工作区和会话归属的 SSH 设备，未派发。'})
      const routes=pinned?matching.filter(r=>r.device===pinned):matching
      let strict=pinned,ranked=preferred
      if(!strict&&choose&&goal&&routes.length>1){
        const candidates=routes.map(({device,transport})=>({device,transport,load:load(device)}))
        try{
          const pick=await choose({goal,area,engine,preferred,candidates})
          const name=typeof pick==='string'?pick:pick?.device
          if(routes.some(r=>r.device===name)){
            ranked=name
            if(pick?.strict)strict=name
          }
        }catch{}
      }
      // A pinned session or explicit device never moves. Probe alternatives
      // only before dispatch, within the same workspace and engine.
      for(let delay=1000;jobs.has(job);delay=Math.min(30000,delay*2)){
        const candidates=routes.filter(r=>!strict||r.device===strict).sort((a,b)=>
          Number(load(a.device)>=3)-Number(load(b.device)>=3)||
          Number(b.device===ranked)-Number(a.device===ranked)||load(a.device)-load(b.device))
        job.device=candidates[0].device
        for(const r of candidates){
          if(!jobs.has(job))return
          let machine
          try{machine=await gateway.prepare(r.device,engine)}catch{continue}
          if(!jobs.has(job))return
          if(ranked&&r.device!==ranked)record('rerouted')
          job.device=r.device
          job.machine=machine
          onPhase?.('queued')
          pump()
          return
        }
        onPhase?.('offline')
        record('probeUnavailable')
        await new Promise(r=>setTimeout(r,delay).unref())
      }
    }
    select().catch(unknown)
    if(!liveInput)return {promise,stop,pid:null}
    return {promise,stop,pid:null,get inputTurn(){return jobs.has(job)&&!stopping?inputTurn:null},
      input(request){
        if(!this.inputTurn||request.turn!==inputTurn||!handle?.input)return {error:'stale'}
        return handle.input(request)
      }}

  }
  return {status,call:(device,request)=>gateway.call(device,request),run,configure(adapter,metric){gateway=adapter;if(metric)record=metric}}
}

export const pool=coordinator()
export function configureSSH(dir,metric,record,session){
  let gateway
  if(split){
    try{
      const registry=deviceRegistry(dir)
      if(registry){
        const {routes,sessions,health,preferred}=registry
        gateway=remoteGateway({routes,sessions,health,preferred},record)
      }
    }catch{metric?.('registryUnavailable')}
  }else gateway=gatewaySSH(dir,undefined,record,session)
  bindDesktopInference(gateway?.infer)
  pool.configure(gateway,metric)
  return gateway
}
