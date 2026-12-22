import {breakdown,obstacle} from './practice.mjs'
import {digest,goalStatus} from './goals.mjs'
import {waiting} from './store.mjs'

const week=7*86400000
const rate=(n,d)=>d?Number((n/d).toFixed(4)):null
const service=new Set(['life','confirm','schedule'])
const rejected=new Set(['wrong','duplicate'])

// Children supply costs and evidence. Only the root can accept the goal.
// Orphaned children (e.g. a plan older than the ledger) are not new goals.
export function executions(rows,reviews={}){
  const groups=new Map(),parents=new Map()
  for(const x of rows){
    if(service.has(x.tool)||x.autonomous||x.diagnostic||x.parentGoal)continue
    if(!groups.has(x.goalId))groups.set(x.goalId,{roots:[],children:[]})
    const group=groups.get(x.goalId)
    group.roots.push(x)
    if(x.tool==='plan'&&x.operation==='start'&&(x.taskId||x.planRef))parents.set(x.planRef??digest(x.taskId),group)
  }
  for(const x of rows)if(x.parentGoal&&!x.autonomous)parents.get(x.parentGoal)?.children.push(x)
  const runs=[]
  for(const [id,{roots,children}] of groups){
    const steps=[...roots,...children]
    const feedback=reviews[id]??children.map(x=>reviews[x.goalId]).find(x=>rejected.has(x))
    const status=rejected.has(feedback)?'failed':feedback==='correct'?'completed':goalStatus(roots)
    const category=roots.every(x=>x.tool===roots[0].tool)?roots[0].tool:'multi'
    const at=Math.min(...roots.map(x=>x.at))
    const trouble=steps.some(x=>x.replanned||x.attempts>1||x.status==='failed'||x.resumes)
    const assisted=steps.some(x=>x.intervention)
    const offered=steps.some(x=>x.advice!==undefined||x.adapterAdvice!==undefined)
    const matched=steps.some(x=>x.advice==='matched'||x.adapterAdvice==='matched')
    const attempts=steps.reduce((n,x)=>n+(x.attempts??1),0)
    runs.push({id,at,status,feedback,category,trouble,assisted,offered,matched,attempts,steps,
      blocked:steps.reduce((n,x)=>n+(x.blocked||0),0)})
  }
  return runs
}

function summarize(runs){
  let completed=0,autonomous=0,troubled=0,recovered=0,assisted=0,blockedDuplicates=0
  let reviewed=0,wrong=0,duplicates=0,steps=0,attempts=0,successSteps=0,pending=0
  const outcomes={},byTool={}
  for(const run of runs){
    const {category,status,feedback,trouble}=run
    if(feedback)reviewed++
    if(feedback==='wrong')wrong++
    if(feedback==='duplicate')duplicates++
    if(waiting.has(status))pending++
    outcomes[status]=(outcomes[status]||0)+1
    const group=byTool[category]??={total:0,completed:0}
    group.total++
    steps+=run.steps.length
    attempts+=run.attempts
    blockedDuplicates+=run.blocked
    if(run.assisted)assisted++
    if(trouble)troubled++
    if(status!=='completed')continue
    completed++;group.completed++
    successSteps+=run.steps.length
    if(!run.assisted){
      autonomous++
      if(trouble)recovered++
    }
  }
  const total=runs.length
  return {total,completed,pending,autonomous,assisted,troubled,recovered,blockedDuplicates,outcomes,byTool,
    steps,attempts,meanSteps:rate(steps,total),meanAttempts:rate(attempts,total),meanSuccessSteps:rate(successSteps,completed),
    reviewed,wrong,duplicates,wrongRate:rate(wrong,reviewed),duplicateRate:rate(duplicates,reviewed),
    completionRate:rate(completed,total),autonomousRate:rate(autonomous,total),recoveryRate:rate(recovered,troubled)}
}

export const reliability=(rows,reviews)=>summarize(executions(rows,reviews))
function compact(runs){
  const {total,completed,completionRate,meanSteps,meanSuccessSteps,meanAttempts,troubled,recovered,recoveryRate,assisted,outcomes}=summarize(runs)
  return {total,completed,completionRate,meanSteps,meanSuccessSteps,meanAttempts,troubled,recovered,recoveryRate,assisted,outcomes}
}
export function growth(rows,reviews,now=Date.now()){
  const all=executions(rows,reviews).filter(x=>x.at>now-30*86400000&&x.at<=now)
  const closed=all.filter(x=>!waiting.has(x.status)&&x.status!=='cancelled')
  const period=days=>closed.filter(x=>x.at>now-(days+7)*86400000&&x.at<=now-days*86400000)
  const recent=compact(period(0)),previous=compact(period(7))
  const offered=closed.filter(x=>x.offered)
  const byTool=Object.fromEntries(Object.entries(Object.groupBy(closed,x=>x.category)).map(([tool,runs])=>
    [tool,compact(runs)]))
  const failures=breakdown(closed.filter(x=>x.status!=='completed').map(x=>{
    const failed=x.steps.findLast(s=>s.status==='failed'||s.error)
    return obstacle({status:x.status,feedback:x.feedback,error:failed?.error})
  }))
  return {byTool,failures,closed:compact(closed),excluded:all.length-closed.length,recent,previous,
    delta:Object.fromEntries(['completionRate','meanSteps','meanSuccessSteps','recoveryRate'].map(k=>[k,
      recent[k]==null||previous[k]==null?null:Number((recent[k]-previous[k]).toFixed(4))])),
    advice:{offered:offered.length,matched:compact(offered.filter(x=>x.matched)),other:compact(offered.filter(x=>!x.matched))}}
}
