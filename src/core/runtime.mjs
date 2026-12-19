import {executionRuntime,workBindings} from './execution.mjs'
import {taskHub} from '../tasks/hub.mjs'
import {join} from 'node:path'
import {workBridge} from '../tools/work/bridge.mjs'
import {config as settings,STATE_DIR} from '../infrastructure/config.mjs'
import {log,readJSON} from '../infrastructure/util.mjs'
import {conversation} from './conversation.mjs'
import {personalCap} from '../channels/feishu/personal.mjs'

// The daemon owns this lifecycle. A missing personal Feishu profile disables
// that adapter only. Voice and the adapter share a single conversation writer.
export function privateRuntime(){
  const config=readJSON(join(STATE_DIR,'voice/config.json'),null)
  const memory=conversation()
  const personal=personalCap(memory)
  let work,execution,retry=0,stopped=false
  function start(){
    if(stopped || Date.now()<retry)return
    try{
      execution??=executionRuntime(workBindings(memory,work))
    }catch{
      retry=Date.now()+60000
      log('Companion 后台执行未启动，保留对话并稍后重试')
    }
    return execution
  }
  return {
    ...personal,name:'personal',
    bindWork(daemon){
      if(personal)return work=personal.bindWork(daemon)
      // The paired app can still use the owner's work queue without personal IM.
      const owner=settings.feishu.userOpenId
      work=workBridge(daemon,async()=>{},!!owner && daemon.cfg.ownerOpenId===owner,
        undefined,undefined,memory.toolResults,memory.agent)
      memory.bindTasks(work)
      return work
    },
    life:lifeCap(memory,()=>execution?.textHub),
    realtime:realtimeCap(config,memory,()=>work,undefined,start),
    execution:{name:'execution',onStart:start,onHeartbeat:start,
      inflight:()=>[execution?.inflight()].filter(Boolean),
      onShutdown(){stopped=true;execution?.close()}},
  }
}

export function realtimeCap(config,memory,getWork,load=()=>import('./transport.mjs'),getExecution){
  if(!config)return
  let voice,opening,closed=false,retry=0
  function start(){
    if(closed || voice || opening)return opening
    opening=Promise.resolve().then(load).then(({serve})=>{
      if(closed)return
      const execution=getExecution?.()
      if(getExecution&&!execution)throw Error('execution unavailable')
      voice=serve(config,execution?{execution}:workBindings(memory,getWork()))
    }).catch(()=>{
      retry=Date.now()+60000
      log('Companion 实时语音未启动，一分钟后重试')
    }).finally(()=>{opening=null})
    return opening
  }
  return {name:'realtime',onStart:start,
    onHeartbeat(now){if(now>=retry)start()},
    inflight:()=>[opening,voice?.inflight()].filter(Boolean),
    onShutdown(){closed=true;voice?.close()}}
}

// Reflection and public reading have separate retry schedules. Neither owns
// a delivery channel. Reminders and unsolicited sharing retain their gates.
export function lifeCap(memory,getHub){
  const fallback=getHub?null:taskHub({memory,background:true})
  const checks=[
    {operation:'reflect',goal:'整理近期共同经历和记忆'},
    {operation:'explore',goal:'依据当前研究计划阅读公开资料'},
    {operation:'think',goal:'根据新证据复核计划和观点'}
  ].map(r=>({...r,next:0}))
  let stopped=false,running
  return {name:'life',onShutdown(){stopped=true},inflight:()=>running?[running]:[],
    onHeartbeat(now){
      if(stopped)return
      memory.sample?.(now)
      const hub=getHub?.()??fallback
      if(!hub||running || checks.every(c=>now<c.next))return
      running=Promise.resolve().then(async()=>{
        for(const c of checks){
          if(stopped)return
          if(now<c.next || !memory[c.operation])continue
          c.next=now+120000
          const input={tool:'life',operation:c.operation,workSpace:['personal'],goal:c.goal,context:''}
          try{
            const plan=c.operation!=='reflect' && (memory.objectives?.().find(x=>x.origin==='research')??memory.lifePlans?.().find(x=>x.state==='active'))
            if(plan)Object.assign(input,{target:plan.id,goal:plan.goal,context:plan.next||''})
            await hub.runLife(input,now)
          }catch{log(c.goal+'未完成，稍后重试')}
        }
      }).finally(()=>{running=null})
    }}
}
