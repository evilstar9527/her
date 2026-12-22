import {trialPlan,sampleMs} from './trials.mjs'
import {activitySummary,recordStep} from './activity.mjs'
import {causes} from './lessons.mjs'

// One clock for the supervisor, disposable page workers and Android.
export const budget=Object.freeze({active:600000,wall:1800000,request:30000,steps:100,legacy:105000,selfCheck:180000})
const effects=new Set(['cart','checkout','freeOption'])
// Only self-contained reads may discard a page. Continuations must
// carry the original grant and cannot manufacture one from a routine.
export function independentRead(plan){
  return !!(plan.readOnly && (plan.query || plan.semantic?.routine) && !plan.previous &&
    !plan.observeOnly && !plan.baseline && !plan.creator && !plan.diagnostic &&
    !plan.semantic?.permission?.showResult && (!plan.resume || plan.canReenter))
}
export function checkpoint(id,plan,now){
  if(!plan.objective || !plan.semantic || !plan.app || !plan.goal || plan.diagnostic ||
    plan.wechatTarget || plan.handoff || plan.semantic.openOnly)return
  const permissions={}
  for(const k of [...effects,'reviewTransfer','showResult'])
    if(!plan.readOnly && plan.semantic.permission?.[k]===true)permissions[k]=true
  if(plan.semantic.permission?.showResult)permissions.showResult=true
  const experiment=plan.trial && plan.readOnly && trialPlan(plan.arm,plan.run)
  return {...experiment,...(experiment?{sampleBudgetMs:sampleMs}:{}),...(independentRead(plan)?{canReenter:true}:{}),attempt:id,started:now,heartbeat:now,remaining:experiment?sampleMs:budget.active,steps:0,issued:[],
    ...(plan.readOnly && plan.baseline?{baseline:true}:{}),deadline:now+budget.wall,goal:plan.goal,query:plan.query,routine:plan.semantic.routine,readOnly:!!plan.readOnly,permissions}
}
export function remaining(j,now){
  return Math.min(j.deadline-now,j.remaining-(j.paused?0:Math.max(0,now-j.started)))
}
export function suspend(j,now,reason){
  if(j.paused)return
  j.remaining=remaining(j,now)
  j.paused=reason
  j.retryAt=now+2000
}
export function continuation(p,now){
  const j=p.job,permission={...j.permissions}
  for(const op of j.issued)permission[op]=false
  // A possibly applied checkout is observation-only. Never tap it again.
  return {...(j.trial && j.readOnly?trialPlan(j.arm,j.run):{}),...(j.canReenter?{canReenter:true}:{}),...(j.reenter?{freshEntry:true}:{}),...(j.baseline?{baseline:true}:{}),app:p.app,objective:true,goal:j.goal,query:j.query,readOnly:j.readOnly,
    semantic:{permission,routine:j.routine},remainingMs:remaining(j,now),resume:true,
    observeOnly:j.issued.includes('checkout'),
    context:{resume:true,issued:j.issued,steps:j.steps,progress:activitySummary(j,j.activity),
      note:'结合 progress 查找未推进的尝试，换一种可行路线，不要从头重复。已签发的动作可能已执行，必须从当前页面核实。不要重复写入。若已尝试加购先核实购物车、数量与价格，若已尝试结算仅观察结果。'}}
}
export function admit(j,action,now){
  if(j.paused || remaining(j,now)<=0 || j.steps>=budget.steps)return false
  if(effects.has(action.op)){
    if(!j.permissions[action.op] || j.issued.includes(action.op))return false
    j.issued.push(action.op)
  }
  j.steps++
  j.heartbeat=now
  return true
}

// A fresh attempt ID fences delayed HTTP responses and Android outbox receipts.
export function supervisor({plans,now,screen,send,save,event,refreshPages,pageState,online,resume,connection,transition=()=>{}}){
  let polling=false,probeAt=0
  const owners=new Map()
  function attach(id,p){
    if(p.job)owners.set(p.job.attempt,id)
  }
  function detach(id){
    const j=plans.get(id)?.job
    if(j)owners.delete(j.attempt)
  }
  function pause(wire,reason){
    const id=owners.get(wire),j=plans.get(id)?.job
    if(!j)return false
    suspend(j,now(),reason)
    screen.cancel(wire)
    const saved=save()
    if(saved)transition(id,'paused',j.deadline)
    return saved
  }
  function guard(wire,action,report){
    const id=owners.get(wire),p=plans.get(id)
    if(!p?.job)return plans.has(wire) && !plans.get(wire).job && !plans.get(wire).forgotten
    if(p.forgotten)return false
    const j=p.job
    if(j.paused || remaining(j,now())<=0)return false
    if(action.op==='reenter'){
      if(!j.canReenter || !(j.query || j.routine) || !j.readOnly || j.issued.length || j.permissions.showResult)return false
      j.canReenter=false
      j.reenter=true
      j.replanned=true
    }
    if(report){
      if(report.instrumented){
        j.instrumented=true
        j.images=(j.images||0)+Number(report.image===true)
        j.actions=(j.actions||0)+Number(!['stop','done','inspect','wait','pause','reenter'].includes(action.op))+(report.native||0)
        if(report.disruption || report.cycles || report.cause)j.disruptions=(j.disruptions||0)+1
      }
      // Do not count local transitions against the remote decision budget.
      if(report.native){
        j.native=(j.native||0)+report.native
        j.cached=(j.cached||0)+report.cached
        if(report.transferred && report.cached)j.transferred=true
        if(report.rejoined)j.rejoined=true
      }
      if(report.cycles){
        j.cycles=(j.cycles||0)+report.cycles
        j.cached=Math.max(0,(j.cached||0)-report.revoked)
        if(!j.cached)j.transferred=j.rejoined=false
      }
      if(['tap','gesture','scroll','scrollBack','dismiss','point'].includes(action.op))j.navigation=(j.navigation||0)+1
      if(causes.has(report.cause))j.causes=[...new Set([...(j.causes||[]),report.cause])]
      if(report.revision>0)j.replanned=true
      if(report.reused===true && action.op==='tap')j.reused=(j.reused||0)+1
    }
    if(action.op!=='stop' && !admit(j,action,now()))return false
    recordStep(j,action.op,now())
    // Persist before allowing a response to leave the Mac. Ambiguous writes
    // stay spent even if the socket dies before delivery.
    return save()
  }
  async function tick(){
    if(polling)return
    polling=true
    try{
      let refreshed=false
      for(const [id,p] of plans){
        const j=p.job
        if(!j || p.forgotten)continue
        const wire=j.attempt
        if(remaining(j,now())<=0 || j.steps>=budget.steps && j.paused){
          send('screen:stop:'+wire)
          event('screen-result:'+id+':手机任务已达到预算，已停止，未重复执行。')
          continue
        }
        if(!j.paused && now()-j.heartbeat>budget.request+10000)pause(wire,'worker')
        if(!online() || (j.paused && now()<j.retryAt))continue
        if(!j.paused && now()<probeAt && !refreshed)continue
        if(!refreshed){await refreshPages();refreshed=true;probeAt=now()+5000}
        if(!online() || plans.get(id)!==p || p.forgotten || j.attempt!==wire || remaining(j,now())<=0)continue
        const state=pageState()
        if(!j.paused){
          if(state?.locked===true)pause(wire,'locked')
          continue
        }
        if(!state || state.locked!==false || state.pages.some(x=>x.app===p.app && x.display==='主屏'))continue
        let plan
        if(resume){
          // The socket may have been replaced, locked or cancelled during RPC.
          const channel=connection(),version=JSON.stringify(j)
          if(!save())continue
          try{plan=await resume(id,wire)}catch{j.retryAt=now()+5000;continue}
          if(!plan||channel!==connection()||!online()||plans.get(id)!==p||p.forgotten||
             state!==pageState()||!j.paused||version!==JSON.stringify(j)||remaining(j,now())<=0||
             plan.app!==p.app||plan.goal!==j.goal||!plan.resume)continue
          plan.remainingMs=Math.min(plan.remainingMs,remaining(j,now()))
        }else plan=continuation(p,now())
        const command=screen.start(plan)
        owners.delete(wire)
        Object.assign(j,{resumes:(j.resumes||0)+1,attempt:command.id,remaining:plan.remainingMs,started:now(),heartbeat:now(),paused:null})
        attach(id,p)
        if(!save() || !send('screen:'+JSON.stringify(command)))pause(command.id,'offline')
        else {
          if(j.reenter){delete j.reenter;save()}
          transition(id,'pending',j.deadline)
        }
      }
    }finally{polling=false}
  }
  return {tick,attach,detach,pause,guard,owner:wire=>owners.get(wire)}
}
