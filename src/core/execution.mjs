import {workspaceService} from '../tasks/workspaces.mjs'
import {sessionStream,activeSessions} from '../tasks/session-stream.mjs'
import {taskDialog} from '../tasks/dialog.mjs'
import {taskText} from '../mind/text.mjs'
import {horizon} from '../tasks/horizon.mjs'
import {taskHub} from '../tasks/hub.mjs'
import {voiceMind} from '../mind/dialogue.mjs'
import {mobileRuntime} from '../tools/mobile/runtime.mjs'
import {companionCore} from './mobile.mjs'
import { quality } from '../infrastructure/observability/quality.mjs'
import path from 'node:path'
import {mkdirSync} from 'node:fs'
import {mobileOpration} from '../tools/mobile/index.mjs'
import {STATE_DIR} from '../infrastructure/config.mjs'

export function workBindings(memory,w){
  return {...memory,planSubmit:w?.planSubmit,voiceSubmit:w?.voiceSubmit,feishuDraft:w?.feishuDraft,resolveGroup:w?.resolveGroup,
        groupWaiting:w?.groupWaiting,subscribeVoice:w?.subscribeVoice,voiceProgress:w?.voiceProgress,
        transferSession:w?.transferSession,bindWorkspace:w?.bindWorkspace,sessionSource:w?.sessionSource,taskOptions:w?.options,taskChange:w?.change,taskDetail:w?.detail,taskObserve:w?.observe,taskSnapshot:w?.snapshot,taskControl:w?.control,taskResolve:w?.resolve,
        taskRevision:w?.revision,forgetQuestion:w?.forgetQuestion}
}

// Owned by the daemon, not by a transport or a call. Both personal IM and
// audio borrow the same state reader, focus, receipts and execution ledger.
export function executionRuntime(memory,dir=path.join(STATE_DIR,'voice')){
  mkdirSync(dir,{recursive:true,mode:0o700})
  const steps=quality(dir,'mobile-steps.json',500)
  const screen=mobileRuntime(dir,{practice:app=>core.practiceNote(app),choices:memory.choices,onReplan:id=>memory.agent?.replan?.(id),metric:(kind,ms)=>setImmediate(steps.record,kind,ms),onFailure(id){
    if(core.pause(id,'worker'))return
    if(core.plans.has(id)){
      try{core.send('screen:stop:'+id)}catch{metrics.record('error')}
      core.event('screen-result:'+id+':操作进程中断，未核实结果，没有重复执行。')
    }
  }})
  const metrics=quality(dir,'quality.json',500)
  memory={...memory,liveTools:new Map(),voiceMind:memory.voiceMind??voiceMind(),metric:(...args)=>setImmediate(metrics.record,...args),quality:()=>metrics.summary()+'\n'+steps.mobileSummary()}
  const core=companionCore(memory,screen,path.join(dir,'continuity.json'),Date.now)
  memory.bindPhone?.(core.snapshot)
  const mobile=mobileOpration(core,screen)
  if(memory.taskObserve && process.env.HER_OFFLINE!=='1'){
    memory.workspaceIndex=workspaceService({file:path.join(dir,'workspaces.json'),epoch:memory.memoryEpoch,
      work:memory.taskDetail,dialog:id=>memory.taskDialog?.context(id)})
    memory.bindWorkspace?.(memory.workspaceIndex)
  }
  const textHub=taskHub({core,memory,mobile,record:metrics.record})
  if(memory.agent){
    try{
      memory.horizon=horizon({file:path.join(dir,'../private/plans.json'),agent:memory.agent,execute:textHub.execute,
        workDetail:memory.taskDetail,epoch:memory.memoryEpoch,record:metrics.record})
      memory.horizon.start()
    }catch{metrics.record('planStoreError')}
  }
  memory.taskState=textHub.stateReader
  memory.bindTaskState?.(memory.taskState)
  memory.taskDialog=taskDialog({agent:memory.agent,stream:sessionStream({work:memory.sessionSource,transfer:memory.transferSession}),file:path.join(dir,'task-dialog.json'),epoch:memory.memoryEpoch,lookup:textHub.detail,apply:textHub.change})
  memory.bindExecution?.(taskText(textHub,memory,core))
  let closed=false,scan,retryTimer,recovering,nextAudit=0
  if(memory.agent?.recover){
    const resume=()=>{
      if(closed||recovering)return
      recovering=Promise.resolve().then(()=>{
        if(Date.now()>=nextAudit){
          nextAudit=Date.now()+30000
          try{
            const n=memory.agent.reconcileReceipts?.({mobile:core.taskHistory(),plans:memory.horizon?.rows()})
            if(n)metrics.record('reconciledReceipts')
            core.reflect()
          }catch{metrics.record('auditError')}
        }
        return memory.agent.recover(textHub.execute)
      })
        .then(n=>{if(n)metrics.record('resumedReads')})
        .catch(()=>metrics.record('resumeError')).finally(()=>{recovering=null})
    }
    retryTimer=setInterval(resume,5000).unref()
    queueMicrotask(resume)
  }
  if(memory.workspaceIndex){
    const refresh=()=>textHub.overview().catch(()=>metrics.record('workspaceScanFailed'))
    scan=setInterval(refresh,300000).unref()
    queueMicrotask(()=>{if(!closed)refresh()})
  }
  return {screen,metrics,core,mobile,textHub,memory,
    inflight(){
      const jobs=[core.inflight(),activeSessions(),recovering,memory.horizon?.inflight()].filter(Boolean)
      return jobs.length?Promise.allSettled(jobs):null
    },
    close(){
      if(closed)return
      closed=true
      clearInterval(scan)
      clearInterval(retryTimer)
      memory.bindWorkspace?.(null)
      memory.bindPhone?.(null)
      memory.bindTaskState?.(null)
      memory.bindExecution?.(null)
      memory.horizon?.close()
      core.close()
      screen.cancel()
      metrics.flush()
      steps.flush()
    }}
}
