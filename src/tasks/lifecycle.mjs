import {isQuery} from './operations.mjs'
import {budget} from '../tools/mobile/lifetime.mjs'

export const waiting=new Set(['executing','pending','approval','prepared','paused','reviewing'])
export const terminal=new Set(['completed','partial','failed','cancelled','unverified'])
// Common restart decision. The executor still validates ownership and the
// exact checkpoint. An uncertain write may only be observed.
export function recoveryMode(row){
  if(row.delivery==='rejected')return 'manual'
  if(row.delivery==='cancelled'||row.delivery==='consumed'||row.status==='completed'||row.status==='cancelled')return 'done'
  if(row.delivery==='queued'||row.delivery==='sent'||row.delivery==='unknown'||row.status==='unverified')return 'observe'
  if(row.status==='pending'&&row.effect===false&&Number.isFinite(row.retryAt))return 'read'
  if(row.status==='pending'||row.status==='executing')return 'attach'
  return 'manual'
}

export function expireRuns(rows,now,onExpire){
  for(const x of rows){
    if(!waiting.has(x.status))continue
    const ttl=x.status==='approval'?600000:x.status==='prepared'?120000:
      x.executor==='mobile'?budget.wall:x.executor==='plan'?30*86400000:86400000
    const deadline=x.deadline??(x.updatedAt??x.at)+ttl
    if(now>deadline&&transition(x,'unverified',deadline))onExpire?.()
  }
  return rows
}

export function workOutcome(x){
  return {draft:'approval',queued:'pending',dispatching:'pending',running:'pending',paused:'paused',
    expired:'cancelled',cancelled:'cancelled',stopped:'cancelled',failed:'failed',undelivered:'failed',
    interrupted:'unverified',unverified:'unverified',delivered:x.messageId?'completed':'unverified',
    replied:x.acceptance||'unverified'}[x.state]
}

// Transport acknowledgement, observed side effect and requested handoff are
// different facts. A failed view after a confirmed send must never invite a resend.
export function mobileOutcome(p,{confirmed,main,share,data}){
  const chat=p.wechatTarget
  const bubble=p.verified&&data?.evidence==='bubble'
  let complete
  if(p.reviewTransfer)complete=p.verified&&p.moved
  else if(chat?.viewOnly)complete=bubble&&(!p.handoff||p.moved)
  else if(chat?.lookup)complete=p.verified
  else if(chat?.body||p.sendOnly)complete=confirmed&&(!(p.afterSent||p.awaitChat)||main&&!share)
  else if(p.handoff||p.semantic?.permission?.showResult)complete=p.moved
  else complete=p.verified||p.publicRead?.ids?.length
  if(complete)return 'completed'
  if(confirmed||p.sentPreviously)return 'partial'
  return data?.status==='not_attempted'?'failed':'unverified'
}

export function acceptedState(state,outcome){
  return outcome==='completed'?'verified':outcome==='unverified'?'receipt':outcome||state
}

export function verdict(r,v){
  if(!v)return 'unverified'
  if(r.tool==='schedule')return v.committed?'completed':'unverified'
  if(v.status==='blocked')return 'blocked'
  if(v.status==='unverified'||v.status==='partial'||v.status==='failed'||v.status==='cancelled')return v.status
  if(v.error)return 'failed'
  if(v.status==='approval')return 'approval'
  if(v.send||v.lookup)return 'prepared'
  if(v.pending||v.id?.toString().startsWith('work:')||r.tool==='mobile'&&v.id&&v.runId)return 'pending'
  if(v.unavailable?.length||v.meta?.partial||v.meta?.unknown)return 'partial'
  if(isQuery(r.tool,r.operation)){
    const d=v.data
    if(!d || v.status!=='completed')return 'unverified'
    if(r.operation==='entries.get'||r.operation==='documents.read')return d.content?'completed':'partial'
    if(r.operation==='unread.count')return Number.isSafeInteger(d.count)?'completed':'unverified'
    return Array.isArray(d.items)?'completed':'unverified'
  }
  if(v.changed||v.data?.acknowledged||Array.isArray(v.items)||r.tool==='memory'&&v.id)return 'completed'
  if(r.tool==='life' && ['idle','updated'].includes(v.state))return v.state
  if(v.state==='checked')return 'checked'
  return 'unverified'
}

// Only a matching receipt can refine uncertainty. Reopening a run needs
// a fresh lease. Duplicate receipts must not keep extending a deadline.
export function transition(row,status,at,{deadline,assisted=false,endedAt=at,review=false,retryAt,successor}={}){
  const replacing=successor!=null&&row.executor==='mobile'&&row.runId!==successor&&
    status==='pending'&&deadline>at&&['prepared','pending','paused','unverified','partial'].includes(row.status)
  if(successor!=null&&!replacing)return false
  const downgrade=review&&row.status==='completed'&&['partial','failed'].includes(status)
  const retry=Number.isFinite(retryAt)&&retryAt>at&&status==='pending'&&
    row.effect===false&&row.readCheckpoint&&['unverified','failed'].includes(row.status)
  if(!waiting.has(row.status)&&row.status!=='unverified'&&!downgrade&&!retry&&!replacing)return false
  if(row.status==='unverified'&&waiting.has(status)&&!retry&&!(deadline>at))return false
  if(row.operation==='stop'&&status==='cancelled')status='completed'
  const intervention=(assisted||status==='approval')&&!row.intervention
  if(intervention)row.intervention=true
  if(replacing)row.runId=successor
  if(!replacing&&row.status===status&&(deadline==null||deadline===row.deadline))return intervention
  Object.assign(row,{status,updatedAt:at})
  if(waiting.has(status)){
    delete row.endedAt
    if(retry)row.retryAt=retryAt
    if(Number.isFinite(deadline))row.deadline=deadline
  }else{
    row.endedAt=endedAt
    delete row.retryAt
    delete row.deadline
  }
  return true
}

export function planProof(p){
  return {verified:p.history.filter(x=>x.status==='completed').length,summary:p.result?.slice(0,450)}
}

export function planOutcome(p){
  if(p.state==='completed'){
    const proof=p.history?planProof(p):p
    return proof.verified>0&&proof.summary?.trim()?'completed':'unverified'
  }
  if(p.state==='cancelled')return 'cancelled'
  if(p.state==='blocked'||p.state==='paused')return 'paused'
  if(p.state==='running')return 'pending'
}

// A checkpoint may describe a transport success without goal acceptance.
// Project this once for the CLI, the App and conversational task observations.
export function acceptanceOf(x){
  if(x.tool==='plan')return planOutcome(x)
  return x.outcome??x.progress?.acceptance??x.acceptance
}

export function workReceipt(job){
  const taskId='work:'+(job.root??job.id)
  const status=workOutcome(job)
  return {taskId,runId:job.id,status,endedAt:job.endedAt}
}

export function phoneState(row,plan,now){
  if(row.outcome)return acceptedState(row.state,row.outcome)
  if(row.state!=='running')return row.state
  if(!plan||plan.orphan||(plan.until??plan.job?.deadline??row.at+budget.legacy)<=now)return 'unverified'
  return plan.job?.paused?'paused':'running'
}

// Missing epochs in legacy checkpoints and zero both mean the initial owner.
export const sameEpoch=(row,epoch)=>(row.epoch??0)===(epoch??0)
export function runtimeRows(rows,epoch,now,onExpire){
  return expireRuns(rows.filter(x=>sameEpoch(x,epoch)&&(now-x.at<30*86400000||
    waiting.has(x.status)&&x.deadline>now)),now,onExpire)
}
