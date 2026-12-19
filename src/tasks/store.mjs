// One lifecycle per (executor, task, run). The runtime persists this ledger.
// Executor checkpoints own resumable capabilities; the ledger never stores them.
import {waiting,terminal,transition,workOutcome,acceptedState,planOutcome} from './lifecycle.mjs'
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
    Object.assign(x,{runId,status:'pending',updatedAt:now(),deadline})
    delete x.endedAt
    save()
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
      const status=workOutcome(job)
      if(!status)continue
      const goalId='direct-'+job.id
      ledger.push({goalId,stepId:goalId,epoch:epoch(),at:job.at,tool:'work',operation:'start',
        executor:'work',runId:job.id,taskId:'work:'+(job.root??job.id),workSpace:Array.isArray(job.project)?job.project:[],attempts:1,
        status,...(waiting.has(status)?{}:{endedAt:job.endedAt??job.at})})
      changed=true
    }
    for(const row of ledger){
      if(row.executor==='work' && (waiting.has(row.status)||row.status==='unverified')){
        const job=byRun.get(row.runId)
        if(!job || row.taskId!=='work:'+(job.root??job.id))continue
        const status=workOutcome(job)
        if(!terminal.has(status) || status===row.status)continue
        if(transition(row,status,now(),{endedAt:job.endedAt}))changed=true
        continue
      }
      if(row.executor||row.taskId||row.status!=='unverified'||!row.effect||
         !['work','feishu','send'].includes(row.tool))continue
      const job=known.get(row.dispatchKey??row.goalId)
      if(!job)continue
      const status=workOutcome(job)
      if(!status)continue
      Object.assign(row,{status,executor:'work',taskId:'work:'+(job.root??job.id),runId:job.id})
      if(waiting.has(status))delete row.endedAt
      else row.endedAt=job.endedAt??now()
      changed=true
    }
    if(changed)save()
  }
  // Read only persisted evidence, never use a task title or a different run.
  function reconcileReceipts({mobile=[],plans=[]}){
    const phones=new Map(mobile.filter(x=>terminal.has(x.outcome)).map(x=>[x.runId,x]))
    const goals=new Map(plans.map(x=>[x.runId,x]))
    const changed=new Set()
    const ledger=rows()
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
    if(row.outcome||!['receipt','verified','unverified'].includes(row.state))return row
    const entry=outcomes.get(row.runId)
    if(!entry||entry.taskId!==row.id)return row
    return {...row,state:acceptedState(row.state,entry.status),outcome:entry.status}
  })
}
