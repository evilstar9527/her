import {conversationService,chatOnly} from '../conversation/service.mjs'
import {serviceClients} from './services/client.mjs'
import {split} from '../infrastructure/wire.mjs'
import {recordResponse} from '../infrastructure/storage/state.mjs'
import {isolatedWorkers} from '../tasks/supervisor.mjs'
import {conversationalMind} from '../mind/dialogue.mjs'
import {executionRuntime,workBindings} from './execution.mjs'
import {taskHub} from '../tasks/hub.mjs'
import {join} from 'node:path'
import {workBridge} from '../tools/work/bridge.mjs'
import {config as settings,STATE_DIR} from '../infrastructure/config.mjs'
import {log,readJSON,writeFileAtomic} from '../infrastructure/util.mjs'
import {monitorConversation} from './evaluation.mjs'
import {conversation} from './conversation.mjs'
import {personalCap} from '../channels/feishu/personal.mjs'

// The daemon owns this lifecycle. A missing personal Feishu profile disables
// that adapter only. Voice and the adapter share a single conversation writer.
export function privateRuntime(requestTurn){
  const config=readJSON(join(STATE_DIR,'voice/config.json'),null)
  const workers=split?serviceClients():process.env.HER_EDGE_DIR&&process.env.HER_OFFLINE!=='1'?
    isolatedWorkers({idleMs:180000,record:(...args)=>execution?.metrics.record(...args)}):undefined
  const memory=conversation({memoryParse:workers?.reflect})
  memory.workers=workers
  let realtime
  const entry=split?conversationService(()=>Boolean(realtime?.inflight().length)):null
  memory.attachPlans=entry?.attach
  if(workers){
    const chat=memory.chat.bind(memory)
    memory.chat=async(...args)=>{
      const started=performance.now()
      let ok=false
      try{
        const result=await chat(...args)
        ok=!!result
        return result
      }finally{setImmediate(recordResponse,ok,performance.now()-started)}
    }
  }
  if(requestTurn)memory.voiceMind=conversationalMind({requestTurn})
  const personal=personalCap(memory)
  let work,execution,endReview,retry=0,stopped=false
  function start(){
    if(stopped || Date.now()<retry)return
    try{
      execution??=executionRuntime(workBindings(memory,work))
      endReview??=monitorConversation(memory)
    }catch{
      retry=Date.now()+60000
      log('Companion 后台执行未启动，保留对话并稍后重试')
    }
    return execution
  }
  realtime=realtimeCap(config,memory,()=>work,undefined,start)
  return {
    ...personal,name:'personal',summarize:workers?.summary,handoff:workers?.handoff,
    bindWork(daemon){
      if(personal)return work=personal.bindWork(daemon)
      // The paired app can still use the owner's work queue without personal IM.
      const owner=settings.feishu.userOpenId
      work=workBridge(daemon,async()=>{},!!owner && daemon.cfg.ownerOpenId===owner,
        undefined,undefined,memory.toolResults,memory.agent,workers?.review)
      memory.bindTasks(work)
      return work
    },
    life:lifeCap(memory,()=>execution?.textHub,join(STATE_DIR,'voice/life-health.json')),
    realtime,
    execution:{name:'execution',onStart:start,onHeartbeat:start,
      inflight:()=>[execution?.inflight()].filter(Boolean),
      onShutdown(){stopped=true;endReview?.();execution?.close();entry?.close();workers?.close()}},
  }
}

export function realtimeCap(config,memory,getWork,load=()=>import('./transport.mjs'),getExecution){
  if(!config)return
  let voice,opening,closed=false,retry=0
  function start(){
    if(closed || voice || opening)return opening
    opening=Promise.resolve().then(load).then(({serve})=>{
      if(closed)return
      const execution=getExecution && (getExecution()??chatOnly(memory))
      voice=serve(config,execution?{execution}:workBindings(memory,getWork()))
    }).catch(()=>{
      retry=Date.now()+60000
      log('Companion 实时语音未启动，一分钟后重试')
    }).finally(()=>{opening=null})
    return opening
  }
  return {name:'realtime',onStart:start,
    onHeartbeat(now){
      if(voice?.degraded){
        const next=getExecution?.()
        if(next)voice.upgrade(next)
      }
      if(now>=retry)start()
    },
    inflight:()=>[opening,voice?.inflight()].filter(Boolean),
    onShutdown(){closed=true;voice?.close()}}
}

// Reflection and public reading have separate retry schedules. Neither owns
// a delivery channel. Reminders and unsolicited sharing retain their gates.
export function lifeCap(memory,getHub,file){
  const fallback=getHub?null:taskHub({memory,background:true})
  const saved=file&&readJSON(file,{})
  const checks=[
    {operation:'reflect',goal:'整理近期共同经历和记忆'},
    {operation:'explore',goal:'依据当前研究计划阅读公开资料'},
    {operation:'think',goal:'根据新证据复核计划和观点'}
  ].filter(r=>!split||r.operation!=='reflect').map(r=>({...r,failures:0,next:0,...saved?.[r.operation]}))
  const running=new Map()
  let stopped=false
  function save(){
    if(!file)return
    const state=Object.fromEntries(checks.map(({operation,next,failures,reason,lastOK,lastFailure})=>
      [operation,{next,failures,reason,lastOK,lastFailure}]))
    try{writeFileAtomic(file,JSON.stringify(state),0o600)}catch{log('后台状态保存失败')}
  }
  async function run(hub,c,now){
    c.next=now+120000
    const input={tool:'life',operation:c.operation,workSpace:['personal'],goal:c.goal,context:''}
    try{
      const plan=c.operation!=='reflect' && (memory.objectives?.().find(x=>x.origin==='research')??memory.lifePlans?.().find(x=>x.state==='active'))
      if(plan)Object.assign(input,{target:plan.id,goal:plan.goal,context:plan.next||''})
      const invoke=()=>hub.runLife(input,now)
      if(memory.workers)await memory.workers.background(c.operation,invoke)
      else await invoke()
      if(c.failures)log(c.goal+'已恢复')
      c.failures=0
      c.reason=undefined
      c.lastOK=now
      if(c.operation==='reflect'&&memory.backlog?.().count)c.next=now+30000
    }catch(error){
      c.failures++
      c.lastFailure=now
      c.next=now+Math.min(3600000,120000*2**Math.min(5,c.failures-1))
      c.reason=Number.isInteger(error?.status)?'HTTP '+error.status:
        error instanceof SyntaxError?'JSON':error?.category??'executor'
      log(c.goal+'未完成，稍后重试 ('+c.reason+')')
    }
    save()
  }
  return {name:'life',onShutdown(){stopped=true},inflight:()=>[...running.values()],
    onHeartbeat(now){
      if(stopped)return
      try{memory.sample?.(now)}catch{log('后台采样失败')}
      const hub=getHub?.()??fallback
      if(!hub)return
      for(const lane of ['memory','learning']){
        const jobs=checks.filter(c=>(c.operation==='reflect')===(lane==='memory') && memory[c.operation] && now>=c.next)
        if(!jobs.length||running.has(lane))continue
        running.set(lane,Promise.resolve().then(async()=>{
          for(const c of jobs)if(!stopped)await run(hub,c,now)
        }).finally(()=>running.delete(lane)))
      }
    }}
}
