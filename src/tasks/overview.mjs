import {taskIdentity} from './goals.mjs'
// One row per logical task. Executor receipts outrank runtime dispatch records.
export function phase(x){
  const s=x.state??x.status
  const acceptance=x.progress?.acceptance??x.acceptance
  if(acceptance==='reviewing'||s==='reviewing'||(!s&&x.active))return 'running'
  if(['running','working','busy','queued','dispatching','pending','executing'].includes(s))return 'running'
  if(['failed','partial','blocked','unverified'].includes(acceptance))return 'attention'
  if(['done','completed','verified','delivered','replied','previous'].includes(s))return 'done'
  if(['unknown','未知','idle','recent activity'].includes(s))return 'unknown'
  return 'attention'
}
export function latest(rows){
  const byId=new Map()
  for(const row of rows){
    const old=byId.get(row.id)
    if(!old || row.at>old.at || (row.at===old.at && Number.isSafeInteger(row.runId) && row.runId>old.runId))byId.set(row.id,row)
  }
  return [...byId.values()]
}
export function selectRows(rows,state='all'){
  const counts={running:0,done:0,attention:0,unknown:0}
  const items=latest(rows).map(x=>{
    const group=phase(x)
    counts[group]++
    return {...x,group}
  }).filter(x=>state==='all'||x.group===state)
  items.sort((a,b)=>Number(b.group==='running')-Number(a.group==='running')||(b.at||0)-(a.at||0))
  return {counts,total:items.length,items}
}
// Project only bounded, non-executable evidence from the runtime ledger.
export function runEvidence(row){
  const retryAt=row.status==='pending'&&Number.isFinite(row.retryAt)?row.retryAt:undefined
  const steps=[]
  if(row.lastInterruption==='offline')steps.push('遇到网络中断')
  if(row.lastInterruption==='unavailable')steps.push('遇到服务暂不可用')
  if(row.attempts>1)steps.push('尝试 '+row.attempts+' 次')
  if(row.resumes)steps.push('恢复 '+row.resumes+' 次')
  if(row.replanned)steps.push('已调整方案')
  if(retryAt)steps.push('等待后台重试')
  return {
    ...(row.runId!=null?{runId:row.runId}:{}),
    ...(Number.isSafeInteger(row.resultCount)?{resultCount:row.resultCount}:{}),
    ...(retryAt?{retryAt}:{}),
    ...(steps.length?{execution:steps.join(' · ')}:{})
  }
}

export function delegated(rows){
  return rows.filter(x=>!x.autonomous&&!['observe','life'].includes(x.tool)&&!x.executor&&!String(x.taskId).startsWith('work:')&&!String(x.taskId).startsWith('mobile:'))
    .map(x=>({...runEvidence(x),id:taskIdentity(x),tool:x.tool,operation:x.operation,at:x.at,endedAt:x.endedAt,state:x.status,workSpace:x.workSpace}))
}
// Whitelist fields for the paired device. No drafts, tool payloads or transcripts.
export function card(x){
  const {id,group,at,endedAt,tool,workSpace,title,app,operation,readOnly}=x
  const name=title||x.goal||({web:'网页搜索',feishu:'飞书',folo:'FOLO 资讯',work:'工作会话',memory:'记忆整理',reminder:'提醒',compose:'微信消息',wechat:'微信',mobile:'手机操作'})[tool]
  return {id,group,at,endedAt,tool,workSpace,...(x.repository?{repository:x.repository}:{}),title:name,app,operation,readOnly,
    host:x.host||x.progress?.host,agent:x.agent||x.progress?.agent,
    ...(tool==='plan'?{created:x.created,nextAt:x.nextAt,verified:x.verified}:{}),
    state:x.state==='replied'&&x.progress?.acceptance?(x.progress.acceptance==='reviewing'?'running':x.progress.acceptance):x.state||x.status,detail:tool==='plan'?x.summary||x.status:tool==='work'?x.status:undefined,
    delivery:x.progress?.delivery,acceptance:x.progress?.acceptance,mirror:x.mirror}
}
