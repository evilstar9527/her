import {recoveryMode} from './lifecycle.mjs'
import {checkpointFor,releaseRead,restoreRead,scheduleRead,recoverable,retryCode,recoveryFor} from './continuation.mjs'
import {titles} from './evidence.mjs'
import {executions,growth} from './growth.mjs'
import {lessons,transitionIndex,matchAdvice,adapterIndex} from './experience.mjs'
// One goal per owner turn. The planner supplies actions, the runtime alone
// decides which evidence is sufficient and whether a dispatch is replayable.
import {randomUUID} from 'node:crypto'
import {digest,goalStatus,taskIdentity} from './goals.mjs'
import {routeHistory,stateText} from '../infrastructure/storage/state.mjs'
import {readJSON,writeFileAtomic} from '../infrastructure/util.mjs'
import {request} from './contract.mjs'
import {isQuery} from './operations.mjs'
import {expireRuns,waiting,taskStore,projectMobile} from './store.mjs'
import {transition,verdict,runtimeRows,sameEpoch} from './lifecycle.mjs'
export {expireRuns}
const day=86400000
export const readonly=r=>isQuery(r.tool,r.operation)||r.tool==='observe'||r.tool==='memory'&&r.operation==='get'||
  r.tool==='reminder'&&r.operation==='list'||r.tool==='lookup'||r.tool==='inbox'
// Interactive turns feed the receipt back immediately. A durable turn can
// yield after a checkpoint and re-enter with the same persisted evidence.
export async function agentLoop({next,dispatch,accept,signal,background=false}){
  for(;;){
    signal?.throwIfAborted()
    const step=await next()
    signal?.throwIfAborted()
    if(step.retry)continue
    if(!step.request)return step.output
    const r=request(step.request,{background})
    const value=await dispatch(r,step)
    signal?.throwIfAborted()
    const result=await accept(value,step,r)
    if(!result?.again)return result?.output
  }
}

export {reliability} from './growth.mjs'

export function agentRuntime({file,reviewsFile,checkpoint,ledger,now=Date.now,epoch=()=>0}={}){
  const previews=new WeakMap()
  let rows=[],broken=false,learned,dirty=false
  const raw=ledger?JSON.stringify(ledger.initial):file && stateText(file)
  if(raw!=null){
    try{
      const saved=JSON.parse(raw)
      if(!Array.isArray(saved)||saved.some(x=>!x?.goalId||!Number.isFinite(x.at)||typeof x.status!=='string'))throw Error('invalid runtime log')
      const fence=epoch()
      rows=saved.filter(x=>sameEpoch(x,fence))
      for(const row of rows)row.epoch=fence
      for(const x of rows)if((!ledger||ledger.writer===(x.owner==='execution'))&&
        (x.status==='executing'||(x.status==='pending'&&x.readCheckpoint?.volatile))){
        transition(x,'unverified',now())
        dirty=true
        scheduleRead(x,now())
      }
    }catch{broken=true}
  }
  function recent(){
    if(ledger)rows=ledger.merge(rows)
    return rows=runtimeRows(rows,epoch(),now(),()=>{dirty=true})
  }
  function save(){
    learned=undefined
    if(broken)return false
    try{
      if(ledger)rows=ledger.merge(rows)
      const fence=epoch()
      rows=rows.filter(x=>x.epoch===fence)
      dirty=false
      if(checkpoint)checkpoint(rows)
      if(!file)return true
      if(rows.length>3000)rows=rows.filter((x,i)=>i>=rows.length-3000||waiting.has(x.status)||x.effect&&now()-x.at<day)
      const durable=rows.filter(x=>x.tool!=="life"||x.status!=="executing")
      if(ledger){
        try{ledger.commit(durable)}catch(e){
          if(e.message!=='stale task snapshot')throw e
          rows=ledger.merge(rows)
          ledger.commit(rows.filter(x=>x.epoch===fence&&(x.tool!=='life'||x.status!=='executing')))
        }
      }
      else writeFileAtomic(file,JSON.stringify(durable),0o600)
      return true
    }catch{dirty=true;return false}
  }
  function session(key,resuming){
    const goalId=resuming?.goalId??(key?digest(key):randomUUID())
    let plan=[],last,options
    function initial(r,branch){
      const stepId=branch?.stepId??randomUUID()
      return {goalId,stepId,...(ledger?.writer?{owner:'execution'}:{}),...(isQuery(r.tool,r.operation)?{taskId:'tool:'+stepId}:{}),
        ...(branch?{required:branch.required,coverage:'unverified',dispatchKey:digest(branch.key)}:{}),
        at:now(),epoch:epoch(),workSpace:r.workSpace,tool:r.tool,operation:r.operation,
        plan,effect:!readonly(r)&&r.tool!=='life',readCheckpoint:checkpointFor(r),status:'executing',attempts:0}
    }
    function batch(requests,verify=false){
      const required=requests.map((r,i)=>digest(goalId+':'+i+':'+r.tool+':'+r.operation))
      const existing=recent().filter(x=>x.goalId===goalId)
      if(existing.length)throw Error('goal already dispatched')
      const branches=required.map((stepId,i)=>({stepId,required,key:goalId+':'+i}))
      const group=requests.map((r,i)=>initial(r,branches[i]))
      if(verify)for(const x of group)x.acceptance='unverified'
      rows.push(...group)
      if(!save()){
        rows.splice(-group.length)
        throw Error('cannot persist plan')
      }
      return branches
    }
    function coverage(verdict){
      const status=['completed','partial','failed'].includes(verdict)?verdict:'unverified'
      const group=recent().filter(x=>x.goalId===goalId&&x.required)
      for(const x of group)x.coverage=status
      if(group.length)save()
      return status
    }
    const outcome=()=>goalStatus(recent().filter(x=>x.goalId===goalId))
    function acceptResults(decision){
      const group=recent().filter(x=>x.goalId===goalId&&x.required)
      if(!group.length||group.some(x=>x.status!=='completed'||x.effect))return
      for(const row of group){
        row.acceptance=['completed','partial','failed'].includes(decision)?decision:'unverified'
        row.reviews=(row.reviews??0)+1
        row.reviewedAt=now()
      }
      save()
    }
    function run(r,env,invoke){
      const effect=!readonly(r)&&r.tool!=='life'
      // Local stores already atomically check their own source keys and revisions.
      const branch=env.branch
      const prior=key&&effect&&!['memory','reminder'].includes(r.tool)&&recent().find(x=>x.goalId===goalId&&x.effect&&(!branch||x.stepId===branch.stepId&&x.attempts>0))
      if(prior){
        prior.blocked=(prior.blocked||0)+1
        save()
        return {status:'blocked',taskId:prior.taskId,runId:prior.runId,literal:'这一轮已经处理过，没有重复执行。'}
      }
      const row=resuming??(branch?recent().find(x=>x.stepId===branch.stepId):initial(r))
      if(!row||row.goalId!==goalId||row.tool!==r.tool||row.operation!==r.operation||row.status!=='executing')throw Error('invalid reservation')
      if(!branch&&!resuming)recent().push(row)
      if(env.parentGoal)row.parentGoal=digest(env.parentGoal)
      if(env.autonomous)row.autonomous=true
      if(r.tool==='observe'&&r.scope==='growth')row.diagnostic=true
      if(!resuming&&!branch){
        const advice=matchAdvice(env.routeOptions??options,r)
        if(advice)row.advice=advice
        options=undefined
      }
      last=row
      if(env.longPlan&&env.valid&&!env.valid()){
        transition(row,'blocked',now())
        save()
        return {status:'blocked',literal:'计划已变更，未执行。'}
      }
      if(!branch&&(effect||row.readCheckpoint)&&!save()){
        transition(row,'blocked',now())
        return {status:'blocked',literal:'无法保存执行记录，未执行。'}
      }
      const attemptVersion=row.resumes??0
      function stale(){
        return row.status==='cancelled'||resuming&&(row.epoch!==epoch()||row.status!=='executing'||(row.resumes??0)!==attemptVersion)
      }
      function fail(e){
        if(stale())throw e
        const code=retryCode(e)
        if(code && !effect && !env.signal?.aborted && row.epoch===epoch() && row.readCheckpoint)
          return accept({status:'failed',error:{code}})
        releaseRead(row)
        transition(row,effect?'unverified':env.signal?.aborted?'cancelled':'failed',now())
        save()
        throw e
      }
      function accept(v){
        if(stale())return {status:'unverified'}
        if(env.signal?.aborted&&!effect)return fail(env.signal.reason)
        const status=verdict(r,v)
        const recovery=status==='failed'&&recoveryFor(row,v?.error,{
          attempts:v?.meta?.attempts,aborted:env.signal?.aborted,epoch:epoch()})
        if(recovery==='immediate'){
          row.replanned=true
          return attempt()
        }
        if(status==='idle' && r.tool==='life'){
          rows=rows.filter(x=>x!==row)
          return v
        }
        const paused=status==='pending'&&v?.paused&&Number.isFinite(v.deadline)
        transition(row,paused?'paused':status,now(),{deadline:v?.deadline})
        if(isQuery(r.tool,r.operation)){
          if(status==='completed'&&r.workSpace?.length===1&&r.workSpace[0]==='personal')
            previews.set(row,titles(v))
          if(Number.isSafeInteger(v?.data?.count))row.resultCount=v.data.count
          else if(Array.isArray(v?.data?.items))row.resultCount=v.data.items.length
        }
        if(r.tool==='observe'){
          row.resultCount=v?.items?.length??v?.data?.items?.length
          if(v?.unavailable?.length)row.missingSources=v.unavailable.length
        }
        if(v?.error?.code==='stale_ref')row.effect=false
        if(v?.error?.code)row.error=v.error.code
        else delete row.error
        row.taskId??=v?.taskId??v?.id
        row.runId=v?.runId
        if(r.tool==='session')row.executor='session'
        if(v?.meta?.adapterAdvice&&['matched','other'].includes(v.meta.adapterAdvice))row.adapterAdvice=v.meta.adapterAdvice
        if(isQuery(r.tool,r.operation)&&Array.isArray(v?.meta?.attempts)&&v.meta.attempts.length)
          row.adapters=v.meta.attempts.slice(0,16).filter(k=>typeof k==='string'&&k.length<=64)
        if(v?.meta?.attempts?.length>1){
          row.attempts+=v.meta.attempts.length-1
          row.replanned=true
        }
        if(status==='approval'||r.operation==='resume'||r.operation==='update')row.intervention=true
        if(status==='pending'||status==='approval'||status==='prepared'){
          row.executor=r.tool==='plan'?'plan':String(row.taskId).startsWith('work:')?'work':'mobile'
          if(v?.send||v?.lookup){row.tool='wechat';row.operation=v.send?'messages.send':'contacts.search'}
        }
        if(recovery==='background'){
          scheduleRead(row,now())
          if(row.retryAt)v={...v,literal:'查询暂时不可用，已安排后台重试。'}
        }
        if(!row.retryAt)releaseRead(row)
        save()
        if(env.envelope&&v?.meta&&isQuery(row.tool,row.operation)&&!branch&&!resuming&&!env.parentGoal)
          options=guide(row)
        if(env.envelope && v?.meta)v.meta.runtime={goalId,stepId:row.stepId,status:row.status,attempts:row.attempts,remaining:remaining(),routes:options?.length?options:undefined}
        return v
      }
      function attempt(){
        row.startedAt??=now()
        row.attempts++
        try{
          env.signal?.throwIfAborted()
          const value=invoke(row.taskId)
          return value?.then?value.then(accept,fail):accept(value)
        }catch(e){return fail(e)}
      }
      return attempt()
    }
    function remaining(){
      const todo=plan.slice()
      for(const x of rows)if(x.goalId===goalId && x.status==='completed'){
        const i=todo.indexOf(x.operation)
        if(i>=0)todo.splice(i,1)
      }
      return todo
    }
    function review(outcome){
      if(!last || waiting.has(last.status))return
      if(['completed','partial','failed'].includes(outcome))last.assessment=outcome
      if(last.status==='completed'&&(remaining().length||outcome==='partial'||outcome==='failed')){
        transition(last,outcome==='failed'?'failed':'partial',now(),{review:true})
      }
      if(last.assessment||last.status==='partial')save()
    }
    return {goalId,batch,coverage,acceptResults,outcome,run,review,plan:steps=>{plan=steps.slice()},remaining}
  }
  const {settle,dispatched,reconcileWork,reconcileReceipts}=taskStore({rows:recent,save,now,epoch})
  function cancelRead(key){
    const id=digest(key)
    const row=recent().findLast(x=>x.goalId===id)
    if(!row||row.effect||!isQuery(row.tool,row.operation)||!waiting.has(row.status))return false
    releaseRead(row)
    transition(row,'cancelled',now())
    save()
    return true
  }
  async function recover(execute,{timeoutMs=45000,candidates}={}){
    if(dirty)save()
    const pending=[]
    for(const row of recent()){
      if(pending.length>=2)break
      if(candidates&&!candidates.has(row.goalId))continue
      if(row.status!=='pending'||!Number.isFinite(row.retryAt)||row.retryAt>now())continue
      const r=recoveryMode(row)==='read'?restoreRead(row):undefined
      delete row.retryAt
      if(!r||!recoverable(row,now())){
        releaseRead(row)
        transition(row,'unverified',now())
        save()
        continue
      }
      row.taskId??=taskIdentity(row)
      if(ledger?.writer)row.owner='execution'
      row.resumes=(row.resumes??0)+1
      row.replanned=true
      transition(row,'executing',now())
      // Charge the retry before invoking external code, including across crashes.
      if(!save()){
        transition(row,'unverified',now())
        scheduleRead(row,now())
        continue
      }
      const resumed=session(null,row)
      pending.push(Promise.resolve().then(()=>{
        if(row.epoch!==epoch()||row.status!=='executing')return
        const controller=new AbortController()
        const timeout=Promise.withResolvers()
        const timer=setTimeout(()=>{
          const error=Object.assign(Error('read deadline'),{code:'ETIMEDOUT'})
          timeout.reject(error)
          controller.abort(error)
        },timeoutMs).unref()
        return Promise.race([Promise.resolve().then(()=>execute(r,{session:resumed,envelope:true,signal:controller.signal})),
          timeout.promise]).finally(()=>clearTimeout(timer))
      }).catch(error=>{
        if(row.status!=='executing'||row.epoch!==epoch())return
        transition(row,'unverified',now())
        if(retryCode(error))scheduleRead(row,now())
        if(!row.retryAt)releaseRead(row)
        save()
      }))
    }
    await Promise.all(pending)
    return pending.length
  }
  // A read batch may finish after the caller has gone away. Re-evaluate
  // only bounded receipt evidence, never dispatch requests from an audit.
  let auditing=false
  async function auditReads(original,judge){
    if(auditing)return
    const ledger=recent()
    for(const row of ledger){
      if(row.acceptance!=='unverified'||row.coverage!=='completed'||!row.required||
         row.reviews>=3||now()-(row.reviewedAt??row.endedAt??now())<30000)continue
      const group=ledger.filter(x=>x.goalId===row.goalId)
      if(!row.required.every(id=>group.some(x=>x.stepId===id))||
         group.some(x=>x.effect||x.status!=='completed'||x.acceptance!=='unverified'||!isQuery(x.tool,x.operation)))continue
      const goal=original(row.taskId)
      if(!goal)continue
      const proof=group.map(x=>({tool:x.tool,operation:x.operation,scope:x.workSpace,
        status:x.status,returnedRecords:x.resultCount,titles:previews.get(x)}))
      auditing=true
      try{
        const result=await judge({goal,brief:JSON.stringify(proof),steps:{evidence:true}})
        if(row.epoch===epoch()&&group.every(x=>x.acceptance==='unverified'))
          session(null,row).acceptResults(result)
      }finally{auditing=false}
      break
    }
  }
  function receipts(){
    return recent().filter(x=>!x.autonomous&&!x.parentGoal&&isQuery(x.tool,x.operation)&&
      x.endedAt!=null&&now()-x.endedAt<1800000&&x.endedAt<=now())
      .sort((a,b)=>b.endedAt-a.endedAt).slice(0,4).map(x=>({
        taskId:x.taskId,tool:x.tool,operation:x.operation,workSpace:x.workSpace,at:x.endedAt,
        status:x.status,coverage:x.coverage,acceptance:x.acceptance,count:x.resultCount,
        titles:x.status==='completed'&&(!x.acceptance||x.acceptance==='completed')&&(!x.coverage||x.coverage==='completed')?previews.get(x):undefined
      }))
  }
  function replan(runId){
    if(!runId)return
    const row=recent().findLast(x=>x.executor==='mobile' && x.runId===runId && x.status==='pending')
    if(row && !row.replanned){row.replanned=true;save()}
  }
  const feedback=()=>reviewsFile?readJSON(reviewsFile,{}):{}
  function learning(){
    const reviews=feedback()
    const current=recent()
    const version=JSON.stringify([epoch(),reviews])
    if(learned?.version===version&&now()-learned.at<30000)return learned
    const history=routeHistory(file,epoch(),now()).concat(current.filter(x=>x.tool!=='life'))
      .sort((a,b)=>a.at-b.at)
    const runs=executions(history,reviews)
    const closed=runs.filter(x=>!waiting.has(x.status)&&x.status!=='cancelled')
    const records=closed.flatMap(x=>x.steps.map(s=>({...s,accepted:x.status==='completed'&&!x.assisted})))
    learned={version,records,reviews,value:lessons(records,reviews,now()),adapter:adapterIndex(closed,now()),next:transitionIndex(closed,now()),at:now()}
    return learned
  }
  function experience(spaces){
    const current=learning()
    if(!spaces?.length)return current.value
    return lessons(current.records.filter(x=>x.workSpace?.length&&x.workSpace.every(s=>spaces.includes(s))),current.reviews,current.at)
  }
  const guide=from=>from?learning().next(from):[]
  const progress=(spaces=[])=>growth(recent().filter(x=>!spaces.length||x.workSpace?.every(s=>spaces.includes(s))),feedback(),now())
  return {volatileGoals:()=>new Set(recent().filter(x=>x.readCheckpoint?.volatile&&x.owner!=='execution'&&x.retryAt<=now()).map(x=>x.goalId)),checkpointReady:()=>!broken&&(!dirty||save()),cancelRead,receipts,auditReads,adapterScore:(r,name)=>learning().adapter(r,name),guide,progress,session,recover,dispatched,replan,settle,reconcileWork,reconcileReceipts,experience,projectMobile:history=>projectMobile(history,recent()),snapshot:()=>recent().map(x=>({...x}))}
}
