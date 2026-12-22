import {recordRequest,saveSample} from '../infrastructure/storage/state.mjs'
import {AsyncLocalStorage} from 'node:async_hooks'
import {fork} from 'node:child_process'

// Isolate decisions, never the state writer. Jobs carry data only. Unexpected
// exits reject exactly one request and never replay a tool invocation.
export function supervisor({entry=new URL('./decision-worker.mjs',import.meta.url),timeout=90000,limit=2,idleMs=0,transport=false,record=()=>{}}={}){
  const active=new Set(),queue=[],idle=new Set()
  function retire(child){
    idle.delete(child)
    clearTimeout(child.expiry)
    if(child.exitCode===null&&!child.signalCode)child.kill('SIGKILL')
  }
  function acquire(env){
    for(const child of idle){
      idle.delete(child)
      clearTimeout(child.expiry)
      if(child.connected&&child.exitCode===null&&!child.killed)return child
      retire(child)
    }
    const child=fork(entry,[],{env,execArgv:['--max-old-space-size=128'],stdio:['ignore','ignore','ignore','ipc']})
    child.on('error',error=>child.fail?child.fail(error):retire(child))
    child.once('exit',()=>{
      idle.delete(child)
      clearTimeout(child.expiry)
      child.fail?.(Error('decision worker exited'))
    })
    child.on('message',msg=>{
      if(msg?.metric==='request')return recordRequest(msg.model,msg.ok,msg.ms)
      if(msg?.metric==='context'&&msg.sample)return saveSample(msg.sample)
      child.reply?.(msg)
    })
    return child
  }
  let closed=false,failed=0
  function pump(){
    while(!closed&&active.size<limit&&queue.length)queue.shift().start()
  }
  function run(method,args,signal){
    return new Promise((resolve,reject)=>{
      signal?.throwIfAborted()
      if(closed||queue.length>=16||transport&&args[2]?.operation==='execute'&&active.size>=limit)return reject(Error('decision worker unavailable'))
      const started=Date.now()
      let child,settled=false
      const abort=()=>finish(signal.reason)
      const timer=setTimeout(()=>finish(Object.assign(Error('decision timed out'),{category:'timeout'})),timeout)
      function finish(error,value){
        if(settled)return
        settled=true
        clearTimeout(timer)
        signal?.removeEventListener('abort',abort)
        const i=queue.indexOf(job)
        if(i>=0)queue.splice(i,1)
        if(child){
          child.fail=child.reply=null
          if(error||!idleMs||closed||!child.connected||child.calls>=100)retire(child)
          else{
            idle.add(child)
            child.expiry=setTimeout(()=>retire(child),idleMs).unref()
          }
        }
        active.delete(job)
        queueMicrotask(pump)
        if(error){failed++;reject(error)}
        else resolve(value)
        record(error?'workerFailure':'workerDone',Date.now()-started)
      }
      const job={cancel:()=>finish(Error('decision worker closed')),start(){
        active.add(job)
        const env={HER_DECISION_CHILD:'1'}
        for(const key of ['HOME','HER_HOME','HER_BRAIN','HER_EDGE_DIR','PATH','TZ','HER_OFFLINE','DEEPSEEK_API_KEY','NODE_EXTRA_CA_CERTS'])
          if(process.env[key]&&(!transport||['HOME','PATH','TZ','HER_OFFLINE'].includes(key)))env[key]=process.env[key]
        try{
          child=acquire(env)
          child.calls=(child.calls??0)+1
          const seq=child.calls
          child.fail=finish
          child.reply=m=>{
            if(idleMs&&m.seq!==seq)return
            finish(m.error?Object.assign(Error(m.error),{status:m.status,category:m.category}):null,m.value)
          }
          child.send({method,args,seq},err=>{if(err)finish(err)})
        }catch(error){finish(error)}
      }}
      signal?.addEventListener('abort',abort,{once:true})
      queue.push(job)
      pump()
    })
  }
  return {
    stats:()=>({active:active.size,waiting:queue.length,failed}),
    session:(machine,device,request)=>run('session',[machine,device,request]),
    decide:(data,tools,signal)=>run('decide',[data,tools],signal),
    authorize:(data,signal)=>run('authorize',[data],signal),
    review:(data,signal)=>run('review',[data],signal),
    interpret:({task,original,runs,turns,actions,stream},text)=>run('interpret',[
      {task,original,runs:runs.slice(0,2),turns:turns.slice(-6),actions,
        stream:{events:stream?.events?.filter(e=>e.role==='user'||e.role==='assistant').slice(-6)}},text]),
    summary:(text,{timeoutMs,system}={})=>run('summary',[text,{timeoutMs:Math.min(timeoutMs??80000,80000),...(system?{system}:{})}]),
    classify:inputs=>run('classify',[inputs]),
    reflect:(text,{system,timeoutMs,signal,notes,entries}={})=>run('reflect',[text,{system,timeoutMs,notes,entries}],signal),
    close(){closed=true;for(const child of idle)retire(child);for(const job of [...active,...queue])job.cancel()}
  }
}

// Never let an index scan, reflection or public reading occupy the task slots.
// Only pure decisions cross IPC. Tool dispatch and durable commits have one owner.
export function isolatedWorkers(options={}){
  const lane=new AsyncLocalStorage()
  const task=supervisor(options)
  const channel=limit=>supervisor({...options,limit,transport:true,timeout:options.timeout??55000,
    entry:options.entry??new URL('../core/nodes/execution-worker.mjs',import.meta.url)})
  const reads=channel(2),writes=channel(1)
  const pool=()=>supervisor({...options,limit:1})
  const memory=pool(),learning=pool(),index=pool(),handoff=pool()
  return {...task,session:(machine,device,request)=>
    (request.operation==='execute'?writes:reads).session(machine,device,request),summary:handoff.summary,classify:index.classify,
    stats:()=>({任务:task.stats(),会话读取:reads.stats(),会话控制:writes.stats(),记忆:memory.stats(),阅读:learning.stats(),分类:index.stats(),交接:handoff.stats()}),
    reflect:(...args)=>(lane.getStore()==='learning'?learning:memory).reflect(...args),
    background:(op,run)=>lane.run(op==='reflect'?'memory':'learning',run),
    close(){for(const w of [task,reads,writes,memory,learning,index,handoff])w.close()}}
}
