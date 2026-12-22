import {consumeObservations} from '../shared/receipts.mjs'
import {planBridge} from '../conversation/plans.mjs'
import {split,rpcHealth} from '../infrastructure/wire.mjs'
import {deviceClient} from '../devices/client.mjs'
import {routed} from '../infrastructure/ingress.mjs'
import {phoneClient} from '../conversation/phone.mjs'
import {goalMetrics} from '../tasks/goals.mjs'
import {storageHealth,responseWindow,outcomeWindows} from '../infrastructure/storage/state.mjs'
import {systemSummary,serviceTrend,handoffHealth} from '../infrastructure/observability/system.mjs'
import {linkHealth,startLinks,diagnostics} from './nodes/link-health.mjs'
import {checks,monitor} from './capabilities.mjs'
import {directory} from './nodes/directory.mjs'
import {pool,configureSSH} from './nodes/coordinator.mjs'
import {workspaceService} from '../tasks/workspaces.mjs'
import {sessionStream,activeSessions} from '../tasks/session-stream.mjs'
import {taskDialog} from '../tasks/dialog.mjs'
import {taskText} from '../mind/text.mjs'
import {horizon} from '../tasks/horizon.mjs'
import {taskHub} from '../tasks/hub.mjs'
import {conversationalMind} from '../mind/dialogue.mjs'
import {mobileRuntime} from '../tools/mobile/runtime.mjs'
import {companionCore} from './mobile.mjs'
import { quality } from '../infrastructure/observability/quality.mjs'
import path from 'node:path'
import {mkdirSync} from 'node:fs'
import {mobileOpration} from '../tools/mobile/index.mjs'
import {STATE_DIR} from '../infrastructure/config.mjs'

export function workBindings(memory,w){
  return {...memory,startSession:w?.startSession,planSubmit:w?.planSubmit,voiceSubmit:w?.voiceSubmit,feishuDraft:w?.feishuDraft,resolveGroup:w?.resolveGroup,
        groupWaiting:w?.groupWaiting,subscribeVoice:w?.subscribeVoice,voiceProgress:w?.voiceProgress,
        transferSession:w?.transferSession,bindWorkspace:w?.bindWorkspace,sessionSource:w?.sessionSource,taskOptions:w?.options,taskChange:w?.change,taskDetail:w?.detail,taskObserve:w?.observe,taskSnapshot:w?.snapshot,taskControl:w?.control,taskResolve:w?.resolve,
        taskRevision:w?.revision,forgetQuestion:w?.forgetQuestion}
}

// Owned by the daemon, not by a transport or a call. Both personal IM and
// audio borrow the same state reader, focus, receipts and execution ledger.
export function executionRuntime(memory,dir=path.join(STATE_DIR,'voice')){
  mkdirSync(dir,{recursive:true,mode:0o700})
  const steps=quality(dir,'mobile-steps.json',500)
  const remote=routed?phoneClient(memory,dir):null
  const screen=remote?.screen??mobileRuntime(dir,{practice:app=>core.practiceNote(app),choices:memory.choices,onReplan:id=>memory.agent?.replan?.(id),metric:(kind,ms)=>setImmediate(steps.record,kind,ms),onFailure(id){
    if(core.pause(id,'worker'))return
    if(core.plans.has(id)){
      try{core.send('screen:stop:'+id)}catch{metrics.record('error')}
      core.event('screen-result:'+id+':操作进程中断，未核实结果，没有重复执行。')
    }
  }})
  const metrics=quality(dir,'quality.json',500)
  memory={...memory,liveTools:new Map(),health:metrics.health,voiceMind:memory.voiceMind??conversationalMind(),metric:(...args)=>setImmediate(metrics.record,...args),quality:()=>metrics.summary()+'\n'+steps.mobileSummary()}
  const foreground=memory.voiceMind
  memory.voiceMind=Object.assign((input,io)=>foreground(input,memory.workers?.services?.()?.execution===null?{...io,chatOnly:true}:io),foreground)
  let snapshotAt=0,summary
  function recentGoals(){
    const now=Date.now()
    if(!summary||now-snapshotAt>15000){
      summary=goalMetrics((memory.agent?.snapshot?.()??[]).filter(r=>r.at>=now-86400000))
      snapshotAt=now
    }
    return summary
  }
  let phoneStatus,closeLinks
  if(process.env.HER_EDGE_DIR&&process.env.HER_OFFLINE!=='1'){
    const stats=split?null:linkHealth(dir)
    memory.linkMetric=stats?.record
    const gateway=configureSSH(process.env.HER_EDGE_DIR,metrics.record,stats?.record,memory.workers?.session)
    const options={dir,epoch:memory.memoryEpoch,work:memory.sessionSource,phone:routed?undefined:()=>phoneStatus?.()}
    memory.nodes=split?deviceClient(pool,options):directory(pool,options)
    if(gateway){
      closeLinks=split?memory.nodes.close:startLinks(gateway,memory.nodes,stats)
      if(split)memory.linkMetric=(_,kind,outcome)=>{if(kind==='display')memory.nodes.display(outcome==='ok')}
      const diagnostic=split?memory.nodes:diagnostics(gateway,memory.nodes,stats)
      memory.probeDevice=diagnostic.probe
      memory.diagnostics=async()=>{
        const services=memory.workers?.services?.()??{}
        const state=key=>services[key]?'online':services[key]===null?'offline':'unknown'
        const e=services.execution,m=services.memory,d=services.devices
        const report=split?await diagnostic.snapshot():{links:diagnostic.snapshot()}
        return {at:Date.now(),...report,outcomes:outcomeWindows(),stability:memory.workers?.stability?.(),chatWindow:responseWindow(STATE_DIR),goals:recentGoals(),
          deliveryProgress:memory.taskDialog?.progress?.(),latency:metrics.latency(),
          storage:{...storageHealth(),delayed},loop:memory.workers?.eventLoop?.(),
          conversation:{state:'online'},devices:{state:state('devices'),rpc:rpcHealth('devices'),android:report.android,observerErrors:report.observerErrors,jobs:d?.jobs,online:memory.nodes.status().filter(x=>x.online).length},
          execution:{state:state('execution'),rpc:rpcHealth('execution'),admissions:e?.admissions,oldest:e?.oldest,
            drift:e?.drift,auditedAt:e?.auditedAt,waitingForEntry:e?.waitingForEntry,waitingForReceipt:e?.waitingForReceipt,jobs:d?.jobs,pages:e?.phone?.active??e?.pages,phone:e?.phone,pending:e?.pending,
            lastRecovery:e?.lastRecovery,receiptFailures:e?.receiptFailures},
          memory:{state:state('memory'),rpc:rpcHealth('memory'),active:m?.active,oldest:m?.check?.oldest,checks:m?.check?.quality,misses:memory.recallMisses?.(),recall:memory.recallStats?.(),count:m?.check?.count,failures:m?.check?.failures,
            stalled:m?.check?.stalled,lastOK:m?.check?.lastOK,next:m?.check?.next}}
      }
    }
  }
  const core=remote?.core??companionCore(memory,screen,path.join(dir,'continuity.json'),Date.now)
  phoneStatus=core.phoneStatus
  memory.bindPhone?.(core.snapshot)
  const mobile=remote?.mobile??mobileOpration(core,screen)
  if(memory.nodes&&process.env.HER_EDGE_DIR&&process.env.HER_OFFLINE!=='1'){
    const service=monitor(checks(dir,memory))
    memory.capabilities=service
    memory.trend=split?memory.nodes.trend:serviceTrend(dir)
    memory.systemSummary=systemSummary(dir,memory)
    memory.health=()=>{
      const rows=[...metrics.health(),...service.summary(),core.online?'手机通道 在线':'手机通道 未连接']
      try{
        const services=memory.workers?.services?.()
        if(services)for(const [key,title] of [['execution','任务执行'],['devices','设备连接'],['memory','长期记忆']])
          rows.push(title+'服务 '+(services[key]?'在线':services[key]===null?'异常':'待检测'))
        const handoff=handoffHealth(path.join(dir,'..'))
        if(handoff)rows.push('话题交接 '+(handoff.failed?'异常':handoff.pending?'等待恢复':'正常'))
      }catch{rows.push('话题交接 待检测')}
      return rows
    }
  }
  if(memory.taskObserve && process.env.HER_OFFLINE!=='1'){
    memory.workspaceIndex=workspaceService({classify:memory.workers?.classify,file:path.join(dir,'workspaces.json'),epoch:memory.memoryEpoch,
      work:memory.taskDetail,dialog:id=>memory.taskDialog?.context(id)})
    memory.bindWorkspace?.(memory.workspaceIndex)
  }
  const textHub=taskHub({core,memory,mobile,checkResults:memory.workers?.review,record:metrics.record})
  const rehearsal=process.env.HER_OFFLINE==='1'&&process.env.HER_REHEARSAL==='1'
  let refresh
  if(memory.agent&&(!rehearsal||split)){
    try{
      memory.horizon=(split?planBridge:horizon)({inbox:()=>memory.liveTools.has("inbox"),attach:memory.attachPlans,workers:memory.workers,file:path.join(dir,'../private/plans.json'),agent:memory.agent,execute:textHub.execute,
        workDetail:memory.taskDetail,epoch:memory.memoryEpoch,record:metrics.record})
      memory.horizon.start()
    }catch{metrics.record('planStoreError')}
  }
  memory.taskState=textHub.stateReader
  memory.bindTaskState?.(memory.taskState)
  const observations=split?{owns:id=>id.startsWith('work:'),consume:consumeObservations}:undefined
  memory.taskDialog=taskDialog({observations,think:memory.workers?.interpret,record:metrics.record,agent:memory.agent,stream:memory.nodes??sessionStream({work:memory.sessionSource,transfer:memory.transferSession}),file:path.join(dir,'task-dialog.json'),epoch:memory.memoryEpoch,lookup:textHub.detail,apply:textHub.change})
  memory.bindExecution?.(taskText(textHub,memory,core))
  memory.capabilities?.start()
  let lastMaintenance=0,delayed=0
  let closed=false,scan,retryTimer,recovering,auditing,nextAudit=0,nextReceipt=0
  if(memory.agent?.recover&&!rehearsal){
    const resume=()=>{
      if(closed)return
      const loop=memory.workers?.eventLoop?.()
      const storage=storageHealth()
      const pressure=loop?.p95>=150||loop?.max>=500||storage.waitP95>=80
      // Defer maintenance only; never defer deadlines, result delivery or
      // cancellation. A sustained overload still gets a bounded maintenance turn.
      const defer=pressure&&Date.now()-lastMaintenance<60000
      if(defer)delayed++
      else{
        lastMaintenance=Date.now()
        void memory.nodes?.recover?.().catch(()=>metrics.record('nodeRecoveryError'))
      }
      if(!defer&&memory.nodes&&Date.now()>=nextReceipt){
        nextReceipt=Date.now()+(loop?.p95>=150?30000:0)
        void memory.taskDialog.recover().catch(()=>metrics.record('sessionRecoveryError'))
      }
      if(!defer&&Date.now()>=nextAudit){
        setImmediate(()=>{
          if(closed)return
          nextAudit=Date.now()+30000
          try{
            if(!remote)core.reflect()
            if(split)return
            const n=memory.agent.reconcileReceipts?.({sessions:memory.taskDialog.receipts(),mobile:core.taskHistory(),plans:memory.horizon?.rows()})
            if(n)metrics.record('reconciledReceipts')
            if(!auditing)auditing=Promise.resolve().then(textHub.auditReads)
              .catch(()=>metrics.record('goalAuditError')).finally(()=>{auditing=null})
          }catch{metrics.record('auditError')}
        })
      }
      if(recovering)return true
      recovering=Promise.resolve().then(()=>{
        if(closed)return
        // Search strings are process-local and must never be serialized for retry.
        const candidates=split?memory.agent.volatileGoals():undefined
        if(!split||candidates.size)return memory.agent.recover(textHub.execute,{candidates})
      })
        .then(n=>{if(n)metrics.record('resumedReads')})
        .catch(()=>metrics.record('resumeError')).finally(()=>{recovering=null})
      return true
    }
    retryTimer=setInterval(resume,5000).unref();queueMicrotask(resume)
  }
  if(memory.workspaceIndex){
    let updating
    refresh=()=>updating??=textHub.overview({passive:true})
      .catch(()=>metrics.record('workspaceScanFailed')).finally(()=>{updating=null})
    scan=setInterval(refresh,300000).unref();queueMicrotask(()=>{if(!closed)refresh()})
  }
  return {screen,metrics,core,mobile,textHub,memory,
    inflight(){
      const jobs=[core.inflight(),activeSessions(),recovering,auditing,memory.horizon?.inflight()].filter(Boolean)
      return jobs.length?Promise.allSettled(jobs):null
    },
    close(){
      if(closed)return
      closed=true
      closeLinks?.()
      memory.taskDialog.close()
      memory.capabilities?.close()
      clearInterval(scan)
      clearInterval(retryTimer)
      memory.bindWorkspace?.(null)
      memory.bindPhone?.(null)
      memory.bindTaskState?.(null)
      memory.bindExecution?.(null)
      memory.horizon?.close()
      core.close()
      screen.cancel?.()
      metrics.flush()
      if(!remote)steps.flush()
    }}
}
