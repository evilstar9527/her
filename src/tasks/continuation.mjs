import {transition} from './lifecycle.mjs'
import {isQuery} from './operations.mjs'
import {request} from './contract.mjs'

// Persist only the parameters that can reproduce the exact read. A transient
// reference, a search phrase, or an authorization must never become a replay.
export function checkpointFor(r){
  if(!isQuery(r.tool,r.operation)||r.target!=null||r.query!=null||r.cursor!=null)return
  const {limit,unread,topic}=r
  return {limit,unread,...(topic?{topic}:{})}
}
export function restoreRead(row){
  if(!row.readCheckpoint||row.effect!==false||!isQuery(row.tool,row.operation))return
  const {limit,unread,topic}=row.readCheckpoint
  try{
    return request({tool:row.tool,operation:row.operation,workSpace:row.workSpace,
      goal:row.operation,context:'',...(topic?{topic}:{}),...(limit!=null?{limit}:{}),...(unread!=null?{unread}:{})})
  }catch{return}
}
export function scheduleRead(row,now){
  const retryAt=now+delays[row.resumes??0]
  if(!recoverable(row,retryAt))return false
  return transition(row,'pending',now,{retryAt})
}

// A transport exception and a structured failure have the same retry semantics.
// Never infer retryability from error text, task names or the user's utterance.
const transient=new Map([
  ['offline','offline'],['unavailable','unavailable'],['ETIMEDOUT','unavailable'],
  ['ECONNRESET','offline'],['ENETUNREACH','offline'],['EAI_AGAIN','offline']
])
export function retryCode(error){
  return transient.get(error?.code??error?.cause?.code)
}
export function recoveryFor(row,error,{attempts,aborted,epoch}){
  const code=retryCode(error)
  if(!code||aborted||epoch!==row.epoch||row.effect!==false||!isQuery(row.tool,row.operation))return
  row.lastInterruption=code
  // Only retry in place if the adapter did not already try other routes.
  if(code==='unavailable' && row.attempts<2 && !attempts?.length)return 'immediate'
  if(row.readCheckpoint)return 'background'
}
const delays=[5000,20000,60000]
const windowMs=900000
export function recoverable(row,at){
  return row.effect===false && (row.resumes??0)<delays.length && at-row.at<windowMs &&
    (row.deadline==null||at<row.deadline) && !!restoreRead(row)
}
