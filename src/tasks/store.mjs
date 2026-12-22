// One lifecycle per (executor, task, run). The runtime persists this ledger.
// Executor checkpoints own resumable capabilities; the ledger never stores them.
import {createHash} from 'node:crypto'
import {waiting,terminal,transition,workReceipt,acceptedState,planOutcome} from './lifecycle.mjs'
export {waiting,expireRuns,workOutcome,mobileOutcome,acceptedState} from './lifecycle.mjs'

export function taskStore({rows,save,now,epoch=()=>0}){
  function settle(executor,runId,status,taskId,deadline,assisted=false){
    if(runId==null||!terminal.has(status)&&!waiting.has(status))return
    let changed=false
    for(const x of rows()){
      if(x.executor!==executor||x.runId!==runId||taskId!=null&&x.taskId!==taskId)continue
      if(transition(x,status,now(),{deadline,assisted}))changed=true
    }
    if(changed)save()
  }
  function dispatched(taskId,runId,deadline,previous){
    const x=rows().findLast(x=>x.taskId===taskId&&x.executor==='mobile'&&
      (x.status==='prepared'||previous!=null&&x.runId===previous&&
        ['pending','paused','unverified','partial'].includes(x.status)))
    if(!x)return
    if(transition(x,'pending',now(),{deadline,successor:runId}))save()
  }
  // A crash can occur after enqueue and before the caller records the ID.
  // Both sides derive the same digest from the original dispatch key.
  function reconcileWork(jobs){
    const byRun=new Map(jobs.map(x=>[x.id,x]))
    const known=new Map(jobs.filter(x=>x.key).map(x=>[x.key.slice(0,24),x]))
    let changed=false
    const ledger=rows()
    for(const job of jobs){
      if(!job.direct || job.key || job.tool || !Number.isFinite(job.id) || !Number.isFinite(job.at) || job.at<(epoch()??0) || now()-job.at>30*86400000 ||
          ledger.some(x=>x.executor==='work'&&x.runId===job.id))continue
      const {status,taskId}=workReceipt(job)
      if(!status)continue
      const goalId='direct-'+job.id
      ledger.push({goalId,stepId:goalId,epoch:epoch(),at:job.at,tool:'work',operation:'start',
        executor:'work',runId:job.id,taskId,workSpace:Array.isArray(job.project)?job.project:[],attempts:1,
        status,...(waiting.has(status)?{}:{endedAt:job.endedAt??job.at})})
      changed=true
    }
    for(const row of ledger){
      if(row.executor==='work' && (waiting.has(row.status)||row.status==='unverified')){
        const job=byRun.get(row.runId)
        if(!job)continue
        const {status,taskId}=workReceipt(job)
        if(row.taskId!==taskId||!status||status===row.status)continue
        if(!terminal.has(status)&&!(waiting.has(row.status)&&waiting.has(status)))continue
        if(transition(row,status,now(),{endedAt:job.endedAt}))changed=true
        continue
      }
      if(row.executor||row.taskId||row.status!=='unverified'||!row.effect||
         !['work','feishu','send'].includes(row.tool))continue
      const job=known.get(row.dispatchKey??row.goalId)
      if(!job)continue
      const {status,taskId,runId,endedAt}=workReceipt(job)
      if(!status)continue
      Object.assign(row,{executor:'work',taskId,runId})
      transition(row,status,now(),{endedAt,deadline:waiting.has(status)?row.at+86400000:undefined})
      changed=true
    }
    if(changed)save()
  }
  // Read only persisted evidence, never use a task title or a different run.
  function reconcileReceipts({mobile=[],plans=[],sessions=[]}){
    const phones=new Map(mobile.filter(x=>terminal.has(x.outcome)).map(x=>[x.runId,x]))
    const goals=new Map(plans.map(x=>[x.runId,x]))
    const changed=new Set()
    const ledger=rows()
    // Receipt identity survives a crash between the executor returning and
    // the ledger commit. An observed echo proves delivery, never goal completion.
    if(sessions.length){
      const index=new Map(sessions.map(s=>[createHash('sha256').update('app:'+s.taskId+':'+s.runId).digest('hex').slice(0,24),s]))
      for(const row of ledger){
        if(row.tool!=='session'||!['unverified','failed'].includes(row.status))continue
        const s=index.get(row.goalId)
        if(!s||row.status==='failed'&&s.delivery!=='rejected'||row.taskId&&row.taskId!==s.taskId||row.runId&&row.runId!==s.runId||
           row.delivery==='rejected'||row.delivery==='cancelled'||row.delivery==='consumed'&&s.delivery!=='consumed')continue
        const phase=s.delivery==='consumed'&&['running','completed','failed','interrupted'].includes(s.phase)&&
          (!row.phase||row.phase==='running')?s.phase:row.phase
        if(row.delivery===s.delivery&&phase===row.phase)continue
        if(!['cancelled','queued','sent','consumed','unknown','rejected'].includes(s.delivery))continue
        Object.assign(row,{taskId:s.taskId,runId:s.runId,executor:'session',delivery:s.delivery,...(phase?{phase}:{}),updatedAt:now()})
        if(s.delivery==='rejected')transition(row,'failed',now())
        changed.add(row)
      }
    }
    // Plans created before runtime registration have no parent row. Import
    // identity and timing only. Never invoke the planner or copy its prompt.
    const known=new Set(ledger.flatMap(x=>[x.taskId,x.goalId,x.dispatchKey]))
    for(const p of goals.values()){
      if(p.id!==p.runId||!/^plan:[a-f0-9]{24}$/.test(p.id)||!planOutcome(p))continue
      const goalId=p.id.slice(5)
      if(known.has(p.id)||known.has(goalId)||!Number.isFinite(p.created)||!Number.isFinite(p.at)||
          p.created<(epoch()??0)||p.created>now()||now()-p.created>=30*86400000)continue
      const row={goalId,stepId:goalId,taskId:p.id,runId:p.id,executor:'plan',tool:'plan',
        operation:'start',at:p.created,epoch:epoch(),status:'executing',attempts:1,effect:true,
        workSpace:p.workSpace??['personal']}
      ledger.push(row)
      changed.add(row)
    }
    for(const row of ledger){
      // Plans persist before returning the ID to the caller. The dispatch
      // digest is the only safe join key across that crash window.
      if(row.tool==='plan'&&row.operation==='start'&&row.status==='unverified'&&!row.executor&&!row.taskId&&row.runId==null){
        const id='plan:'+(row.dispatchKey??row.goalId)
        if(goals.get(id)?.id===id){
          Object.assign(row,{executor:'plan',taskId:id,runId:id})
          changed.add(row)
        }
      }
      if(row.runId==null||!row.taskId)continue
      const plan=row.executor==='plan'
      const receipt=plan?goals.get(row.runId):row.executor==='mobile'?phones.get(row.runId):null
      if(!receipt||receipt.id!==row.taskId)continue
      const status=plan?planOutcome(receipt):receipt.outcome
      const deadline=plan?receipt.at+30*86400000:undefined
      if(status&&transition(row,status,now(),{deadline:waiting.has(status)?deadline:undefined,endedAt:receipt.endedAt}))changed.add(row)
    }
    if(changed.size)save()
    return changed.size
  }
  return {settle,dispatched,reconcileWork,reconcileReceipts}
}

// Project the same run into App, CLI and conversation. Older checkpoints may
// only have a transport receipt. Never borrow proof from another run.
export function projectMobile(history,ledger){
  const outcomes=new Map()
  for(const item of ledger){
    if(item.executor==='mobile' && terminal.has(item.status))outcomes.set(item.runId,item)
  }
  return history.map(row=>{
    if(row.outcome)return {...row,state:acceptedState(row.state,row.outcome)}
    if(!['receipt','verified','unverified'].includes(row.state))return row
    const entry=outcomes.get(row.runId)
    if(!entry||entry.taskId!==row.id)return row
    return {...row,state:acceptedState(row.state,entry.status),outcome:entry.status}
  })
}
