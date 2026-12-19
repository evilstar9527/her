import {checkpointFor,restoreRead,scheduleRead,recoverable,retryCode,recoveryFor} from './continuation.mjs'
import {executions,growth} from './growth.mjs'
import {lessons,transitionIndex,matchAdvice,adapterIndex} from './experience.mjs'
// One goal per owner turn. The planner supplies actions, the runtime alone
// decides which evidence is sufficient and whether a dispatch is replayable.
import {randomUUID} from 'node:crypto'
import {digest,taskIdentity} from './goals.mjs'
import {routeHistory,stateText} from '../infrastructure/storage/state.mjs'
import {readJSON,writeFileAtomic} from '../infrastructure/util.mjs'
import {request} from './contract.mjs'
import {isQuery} from './operations.mjs'
import {expireRuns,waiting,taskStore,projectMobile} from './store.mjs'
import {transition,verdict} from './lifecycle.mjs'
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

export function agentRuntime({file,reviewsFile,checkpoint,now=Date.now,epoch=()=>0}={}){
  let rows=[],broken=false,learned,dirty=false
  const raw=file && stateText(file)
  if(raw!=null){
    try{
      const saved=JSON.parse(raw)
      if(!Array.isArray(saved)||saved.some(x=>!x?.goalId||!Number.isFinite(x.at)||typeof x.status!=='string'))throw Error('invalid runtime log')
      rows=saved.filter(x=>x.epoch===epoch())
      for(const x of rows)if(x.status==='executing'){
        transition(x,'unverified',now())
        dirty=true
        scheduleRead(x,now())
      }
    }catch{broken=true}
  }
  function recent(){
    rows=rows.filter(x=>x.epoch===epoch() && now()-x.at<30*day)
    return expireRuns(rows,now(),()=>{dirty=true})
  }
  function save(){
    learned=undefined
    if(broken)return false
    rows=rows.filter(x=>x.epoch===epoch())
    try{
      dirty=false
      if(checkpoint)checkpoint(rows)
      if(!file)return true
      if(rows.length>3000)rows=rows.filter((x,i)=>i>=rows.length-3000||waiting.has(x.status)||x.effect&&now()-x.at<day)
      writeFileAtomic(file,JSON.stringify(rows.filter(x=>x.tool!=="life"||x.status!=="executing")),0o600)
      return true
    }catch{dirty=true;return false}
  }
  function session(key,resuming){
    const goalId=resuming?.goalId??(key?digest(key):randomUUID())
    let plan=[],last,options
    function initial(r,branch){
      const stepId=branch?.stepId??randomUUID()
      return {goalId,stepId,...(isQuery(r.tool,r.operation)?{taskId:'tool:'+stepId}:{}),
        ...(branch?{required:branch.required,coverage:'unverified',dispatchKey:digest(branch.key)}:{}),
        at:now(),epoch:epoch(),workSpace:r.workSpace,tool:r.tool,operation:r.operation,
        plan,effect:!readonly(r)&&r.tool!=='life',readCheckpoint:checkpointFor(r),status:'executing',attempts:0}
    }
    function batch(requests){
      const required=requests.map((r,i)=>digest(goalId+':'+i+':'+r.tool+':'+r.operation))
      const existing=recent().filter(x=>x.goalId===goalId)
      if(existing.length)throw Error('goal already dispatched')
      const branches=required.map((stepId,i)=>({stepId,required,key:goalId+':'+i}))
      const group=requests.map((r,i)=>initial(r,branches[i]))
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
      if(!branch&&(effect||row.readCheckpoint)&&!save()){
        transition(row,'blocked',now())
        return {status:'blocked',literal:'无法保存执行记录，未执行。'}
      }
      function fail(e){
        const code=retryCode(e)
        if(code && !effect && !env.signal?.aborted && row.epoch===epoch() && row.readCheckpoint)
          return accept({status:'failed',error:{code}})
        transition(row,effect?'unverified':env.signal?.aborted?'cancelled':'failed',now())
        save()
        throw e
      }
      function accept(v){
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
          if(Number.isSafeInteger(v?.data?.count))row.resultCount=v.data.count
          else if(Array.isArray(v?.data?.items))row.resultCount=v.data.items.length
        }
        if(v?.error?.code==='stale_ref')row.effect=false
        if(v?.error?.code)row.error=v.error.code
        else delete row.error
        row.taskId??=v?.taskId??v?.id
        row.runId=v?.runId
        if(r.tool==='session')row.executor='session'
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
      if(last.status==='completed'&&(remaining().length||outcome==='partial'||outcome==='failed')){
        transition(last,outcome==='failed'?'failed':'partial',now(),{review:true})
        save()
      }
    }
    return {goalId,batch,coverage,run,review,plan:steps=>{plan=steps.slice()},remaining}
  }
  const {settle,dispatched,reconcileWork,reconcileReceipts}=taskStore({rows:recent,save,now,epoch})
  async function recover(execute){
    if(dirty)save()
    const pending=[]
    for(const row of recent()){
      if(pending.length>=2)break
      if(row.status!=='pending'||!Number.isFinite(row.retryAt)||row.retryAt>now())continue
      const r=restoreRead(row)
      delete row.retryAt
      if(!r||!recoverable(row,now())){
        transition(row,'unverified',now())
        save()
        continue
      }
      row.taskId??=taskIdentity(row)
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
        return execute(r,{session:resumed,envelope:true})
      }).catch(error=>{
        if(row.status!=='executing'||row.epoch!==epoch())return
        transition(row,'unverified',now())
        if(retryCode(error))scheduleRead(row,now())
        save()
      }))
    }
    await Promise.all(pending)
    return pending.length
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
    learned={version,value:lessons(records,reviews,now()),adapter:adapterIndex(closed,now()),next:transitionIndex(closed,now()),at:now()}
    return learned
  }
  const experience=()=>learning().value
  const guide=from=>from?learning().next(from):[]
  const progress=(spaces=[])=>growth(recent().filter(x=>!spaces.length||x.workSpace?.every(s=>spaces.includes(s))),feedback(),now())
  return {adapterScore:(r,name)=>learning().adapter(r,name),guide,progress,session,recover,dispatched,replan,settle,reconcileWork,reconcileReceipts,experience,projectMobile:history=>projectMobile(history,recent()),snapshot:()=>recent().map(x=>({...x}))}
}
