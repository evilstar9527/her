import {findSubsection,CHAT_HEADING} from '../infrastructure/terminal/handoff.mjs'
export function trackHandoff(t,result){
  if(!result?.receipt)return
  const list=t.journalReceipts??=[]
  if(!list.some(r=>r.date===result.receipt.date&&r.title===result.receipt.title))list.push(result.receipt)
}
// A missing journal may also have been edited by the owner. Hold cleanup
// and report the discrepancy without resurrecting deliberately removed text.
export function auditHandoffs(t,root){
  if(!t.journalReceipts?.length)return false
  const missing=t.journalReceipts.filter(({date,title})=>{
    try{return !findSubsection(date,CHAT_HEADING,title,root)?.summary}catch{return true}
  }).length
  if((t.missingHandoffs??0)===missing)return false
  t.missingHandoffs=missing
  return true
}

// Enqueued in the same state transaction that replaces a session. This queue
// survives a restart and never exposes old turns to a different workspace.
export function remaining(t){
  const after=t.sessionId&&t.handoffProgress?.sid===t.sessionId?t.handoffProgress.end:null
  return [...(t.unsummarized??[]),...(t.routeTurns??[])].filter(m=>!after||!m.ts||Date.parse(m.ts)>Date.parse(after))
}
export function appendTurns(t,messages){
  const all=[...(t.routeTurns??[]),...messages]
  t.routeTurns=all.slice(-60)
  if(all.length>60){
    const temp={...t,routeTurns:all.slice(0,-60)}
    t.unsummarized=remaining(temp)
  }
}
export function detachHandoff(t){
  if(!t.route)return
  const routeTurns=remaining(t)
  if(t.sessionId&&!t.handoffDone&&routeTurns.length){
    const jobs=t.deferredHandoffs??=[]
    jobs.push({cont:t.handoffProgress?.sid===t.sessionId&&!!t.handoffProgress?.end,sessionId:t.sessionId,routeTurns,topic:t.title,startedAt:t.createdAt,lastActiveAt:t.lastActiveAt})
  }
  delete t.unsummarized
  delete t.handoffProgress
  delete t.handoffCheckedAt
  delete t.partialFail
}
const running=new WeakSet()
export async function drainHandoffs(d,t){
  const job=t.deferredHandoffs?.[0]
  if(!job||running.has(job)||job.next>d.now()||d.handoffs.has(t.key))return
  running.add(job)
  try{
    const result=await d.handoffFn({...job,force:true})
    if(!result?.summary)throw Error('missing durable summary')
    trackHandoff(t,result)
    t.deferredHandoffs.shift()
    t.lastRecoveredAt=d.now()
  }catch{
    job.failures=(job.failures??0)+1
    job.next=d.now()+Math.min(14400000,600000*2**(job.failures-1))
  }finally{running.delete(job);d.save()}
}
