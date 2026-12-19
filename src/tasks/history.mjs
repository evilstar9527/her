// Metadata only. A receipt may close a run, but it cannot enqueue another one.
// No credentials, message drafts, write capabilities or page contents here.
import {budget} from '../tools/mobile/lifetime.mjs'
import {activitySummary,recordStep} from '../tools/mobile/activity.mjs'
import {scopesOf} from './projects.mjs'
import {containsSecret,MASK} from '../infrastructure/util.mjs'
export function mobileHistory(saved=[],now=Date.now){
  // Field trials cannot evict ordinary task receipts.
  let tests=0,daily=0
  const rows=Array.isArray(saved)?saved.slice().reverse()
    .filter(x=>x.trial?++tests<=24:++daily<=120).reverse():[]
  function begin(runId,plan){
    if(plan.diagnostic || plan.selfCheck)return
    const id=plan.taskId||'mobile:'+runId
    plan.taskId=id
    const goal=plan.objective && plan.readOnly && typeof plan.goal==='string' &&
      !containsSecret(plan.goal) && !plan.goal.includes(MASK) ? plan.goal : undefined
    const action=plan.wechatTarget?.viewOnly?'核对微信聊天页':plan.wechatTarget?.lookup?'查找微信联系人':
      plan.wechatTarget?.body?'发送微信消息':plan.handoff?'切到主屏接管':undefined
    rows.push({id,runId,app:plan.app,...(goal?{search:!!plan.query}:{}),...(plan.trial?{trial:true}:{}),...(plan.workSpace?.length?{workSpace:plan.workSpace}:{}),action,at:now(),state:'running',goal,resumable:!!goal})
    const same=x=>!!x.trial===!!plan.trial
    if(rows.filter(same).length>(plan.trial?24:120))rows.splice(rows.findIndex(same),1)
  }
  function end(runId,state,job){
    const row=rows.findLast(r=>r.runId===runId)
    if(row)Object.assign(row,{state,endedAt:now()})
    if(row && job){
      if(job.activity)row.activity=job.activity
      const {steps,reused=0,replanned=false,resumes=0,causes=[]}=job
      row.learning={steps,reused,...(job.cycles?{cycles:job.cycles}:{}),replanned,resumes,causes,navigation:job.navigation||0,
        native:job.native||0,...(state!=='verified' && job.cached?{localMatches:job.cached}:{}),...(job.rejoined && state==='verified'?{rejoined:true}:{}),...(job.transferred && state==='verified'?{transferred:true}:{}),deviceHits:state==='verified'?job.cached||0:0}
    }
  }
  function list(plans){
    return rows.slice().reverse().map(x=>{
      const p=plans.get(x.runId)
      const stale=x.state==='running' && (!p || p.orphan || p.until<=now())
      const {activity,...row}=x
      const execution=activitySummary(p?.job||x.learning,p?.job?.activity||activity,budget.steps)
      return {...row,...(execution?{execution}:{}),state:stale?'unverified':p?.job?.paused?'paused':x.state}
    })
  }
  function step(id,op,hit){
    const row=rows.findLast(r=>r.runId===id)
    if(row?.state!=='running'||!recordStep(row,op,now()))return
    const stats=row.learning??={steps:0,reused:0,navigation:0,causes:[]}
    if(typeof hit==='boolean'){stats.navigation++;if(hit)stats.reused++}
    if(op==='ambiguous')stats.causes=['ambiguous']
    if(!['verified','found','stop','ambiguous'].includes(op))stats.steps++
  }
  return {begin,end,list,step,clear(){rows.length=0},rows}
}

export function workRecord(x){
  return {tool:x.tool||'work',id:'work:'+(x.root??x.id),runId:x.id,...(x.acceptance?{acceptance:x.acceptance}:{}),workSpace:scopesOf(x.project),project:x.project||[],state:x.state,at:x.at,endedAt:x.endedAt}
}

// One observation per logical, terminal job. Don't count an attempt,
// a cancellation, or a missing checkpoint as a successful completion.
export function mobileStats(rows){
  const groups=new Map()
  for(const {app,state,learning,trial} of rows){
    if(trial)continue
    if(!learning || !['verified','receipt','failed','partial'].includes(state))continue
    if(!groups.has(app))groups.set(app,{app,total:0,verified:0,withReuse:0,verifiedWithReuse:0,
      replanned:0,recovered:0,resumed:0,steps:0,causes:{}})
    const g=groups.get(app),ok=state==='verified'
    g.total++
    g.steps+=learning.steps
    if(ok)g.verified++
    if(learning.reused || learning.deviceHits){g.withReuse++;if(ok)g.verifiedWithReuse++}
    if(learning.resumes)g.resumed++
    if(learning.replanned){g.replanned++;if(ok)g.recovered++}
    for(const c of learning.causes)g.causes[c]=(g.causes[c]||0)+1
  }
  return [...groups.values()].map(g=>({...g,verifiedRate:g.verified/g.total,
    meanSteps:g.steps/g.total,reuseRate:g.withReuse/g.total,recoveryRate:g.replanned?g.recovered/g.replanned:null}))
}
