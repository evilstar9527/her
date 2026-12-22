// Fixed vocabulary only. Never copy goals, screenshots, recipient names or
// provider messages into a review or a subsequent planner request.
import {acceptedState} from './lifecycle.mjs'
import {checkStatus} from '../tools/mobile/receipt.mjs'
import {operationLabel,reasonLabel} from '../tools/mobile/activity.mjs'
const day=86400000
const reasons=new Map(Object.entries({
  interrupted:'执行中断',partial:'只完成部分目标',receipt:'缺少验收证据',unverified:'缺少验收证据',
  not_attempted:'设备未执行',unknown:'执行结果未知','not-dispatched':'未派发',
  scope:'权限范围不足',auth:'授权失效',identity:'身份未核实',offline:'连接中断',invalid_result:'返回内容无效',
  timeout:'请求超时',stale_ref:'引用过期',blocked:'操作受限',wrong:'结果不符',duplicate:'重复执行'
}))
const label=code=>reasonLabel(code)??reasons.get(code)
export function obstacle(row){
  const state=row.outcome??row.state??row.status
  if(['completed','verified','cancelled','running','paused','executing','pending','approval','prepared','reviewing'].includes(state))return
  if(row.activity?.at(-1)?.op==='ambiguous')return label('ambiguous')
  const report=checkStatus(row.deviceStatus??row.summary)
  if(report!=='未验证' && state==='failed')return report
  return label(row.feedback)??label(row.error)??label(row.learning?.causes?.at(-1))??
    label(row.data?.status)??label(state)??'原因未定位'
}
export function breakdown(labels){
  return Object.entries(Object.groupBy(labels.filter(Boolean),x=>x))
    .map(([name,group])=>({name,count:group.length})).sort((a,b)=>b.count-a.count)
}
export function measurement(row){
  const x=row.learning
  const reason=obstacle(row)
  if(!Number.isSafeInteger(x?.steps))return reason?{reason}:undefined
  const remote=x.navigation??x.reused??0,local=x.native??x.deviceHits??0
  return {steps:x.steps+(x.native||0),hits:Math.min(remote,x.reused||0)+Math.min(local,x.localMatches??x.deviceHits??0),
    eligible:remote+local,resumes:x.resumes||0,reason}
}
function summarize(tasks){
  const measured=tasks.filter(x=>x.measured)
  const sum=k=>measured.reduce((n,x)=>n+x[k],0)
  const verified=tasks.filter(x=>x.ok).length
  const reused=measured.filter(x=>x.eligible>0 && x.hits>0)
  return {total:tasks.length,verified,measured:measured.length,steps:sum('steps'),
    hits:sum('hits'),eligible:sum('eligible'),reused:reused.length,
    reusedOK:reused.filter(x=>x.ok).length,failures:breakdown(tasks.map(x=>x.reason))}
}
// Inputs can be chronological (checkpoint) or newest first (App).
export function mobileVerdicts(rows,now=Date.now()){
  const groups=new Map()
  for(const row of rows){
    if(!row.app||row.trial||row.at>now||row.endedAt>now)continue
    const id=row.id??row.runId??row
    if(!groups.has(id))groups.set(id,[])
    groups.get(id).push(row)
  }
  const tasks=[]
  for(const runs of groups.values()){
    const last=runs.reduce((a,b)=>b.at>a.at?b:a)
    const at=last.endedAt??last.at
    const state=acceptedState(last.state,last.outcome)
    if(at<=now-30*day||!['verified','receipt','unverified','partial','failed','interrupted','not-dispatched'].includes(state))continue
    const samples=runs.map(measurement).filter(x=>x?.steps!=null)
    const sum=k=>samples.reduce((n,x)=>n+x[k],0)
    tasks.push({app:last.app,ok:state==='verified',state,last,runs,measured:samples.length===runs.length,
      steps:sum('steps'),hits:sum('hits'),eligible:sum('eligible'),reason:obstacle(last)})
  }
  return tasks
}
function byApp(tasks){
  return Object.entries(Object.groupBy(tasks,x=>x.app))
    .map(([app,group])=>({app,...summarize(group)})).sort((a,b)=>b.total-a.total)
}
export function practice(rows,now=Date.now()){
  const tasks=mobileVerdicts(rows,now)
  return {...summarize(tasks),apps:byApp(tasks)}
}
export function review(rows,now){
  const tasks=mobileVerdicts(rows,now)
  const apps=byApp(tasks)
  return {version:3,at:now,apps:apps.map(({app,total,verified,reused,reusedOK,failures})=>{
    const issue=failures.find(f=>f.name!=='原因未定位' && f.name!=='缺少验收证据')
    const stalls=breakdown(tasks.filter(x=>x.app===app&&!x.ok&&x.last.activity?.length)
      .map(x=>operationLabel(x.last.activity.findLast(s=>!['wait','stop'].includes(s.op))?.op)))
    const notes=[]
    if(issue)notes.push('优先检查「'+issue.name+'」相关风险（'+issue.count+'/'+total+'）')
    if(stalls.length)notes.push('未核实任务常停在「'+stalls[0].name+'」附近（'+stalls[0].count+' 次），检查上一步是否生效，未推进时换入口')
    if(!issue&&!stalls.length && total>verified)notes.push('有 '+(total-verified)+' 项缺乏明确原因，先核实当前状态，避免重复执行')
    if(reused)notes.push('复用后核实 '+reusedOK+'/'+reused)
    if(reused>1 && reusedOK<reused)notes.push('重新比对页面与旧路径，证据不符时探索其他入口')
    return {app,note:notes.join('。')||'已核实 '+verified+'/'+total+'，继续积累路径样本'}
  })}
}
