import {stability} from '../../infrastructure/observability/stability.mjs'
import {monitorEventLoopDelay} from 'node:perf_hooks'
import {siblings} from '../../shared/services.mjs'
import {request} from '../../infrastructure/wire.mjs'

export function serviceClients(){
  const state={},calls=new Set()
  const health=stability('services')
  let previous=0
  const lag=monitorEventLoopDelay({resolution:25})
  lag.enable()
  let closed=false
  const poll=()=>Promise.all(siblings.map(async name=>{
    try{
      const result=await request(name,'status',[],{ms:2000})
      state[name]=result?.protocol===1?result:null
    }
    catch{state[name]=null}
  })).then(()=>{
    if(closed)return
    const now=Date.now()
    if(previous&&now-previous>9000)health.count('missed',Math.round((now-previous)/5000)-1)
    previous=now
    health.count('samples')
    for(const name of siblings)if(state[name])health.count(name)
    if(state.devices?.android?.execution&&state.execution?.phone?.attached)health.count('path')
    if(state.devices?.android?.state==='ready'&&state.devices.android.actions)health.count('display')
    if(state.execution?.drift)health.count('drift')
    if(state.memory?.check?.stalled)health.count('stalled')
    health.flush()
  })
  const sample=()=>({p95:Math.round(lag.percentile(95)/1e6),p99:Math.round(lag.percentile(99)/1e6),max:Math.round(lag.max/1e6)})
  let window
  const timer=setInterval(()=>{window=sample();lag.reset();void poll()},5000).unref()
  poll()
  function call(name,op,args,signal,ms=95000){
    if(closed)return Promise.reject(Error('stopping'))
    const controller=new AbortController()
    calls.add(controller)
    return request(name,op,args,{signal:signal?AbortSignal.any([signal,controller.signal]):controller.signal,ms})
      .finally(()=>calls.delete(controller))
  }
  return {
    stats(){
      const result={}
      for(const [name,keys] of [['memory',['记忆','阅读','交接']],['execution',['任务','分类']],['devices',['会话读取','会话控制']]])
        for(const key of keys)if(state[name]?.workers[key])result[key]=state[name].workers[key]
      return result
    },
    services:()=>state,stability:health.report,phoneEcho:ms=>health.duration('echo',ms),
    eventLoop:()=>window??sample(),
    decide:(data,tools,signal)=>call('execution','decide',[data,tools],signal),
    authorize:(data,signal)=>call('execution','authorize',[data],signal),
    review:(data,signal)=>call('execution','review',[data],signal),
    interpret:({task,original,runs,turns,actions,stream},text)=>call('execution','interpret',[
      {task,original,runs:runs.slice(0,2),turns:turns.slice(-6),actions,
        stream:{events:stream?.events?.filter(e=>e.role==='user'||e.role==='assistant').slice(-6)}},text],undefined,25000),
    classify:data=>call('execution','classify',[data]),
    summary:(text,{timeoutMs,system}={})=>call('memory','summary',[text,{timeoutMs,system}]),
    handoff:data=>call('memory','handoff',[data],undefined,900000),
    reflect:(text,{signal,...opts}={})=>call('memory','reflect',[text,opts],signal),
    background:(_,run)=>run(),
    close(){health.flush(true);lag.disable();closed=true;clearInterval(timer);for(const c of calls)c.abort()}
  }
}
