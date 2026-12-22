import {acceptanceOf} from './lifecycle.mjs'
import {taskIdentity} from './goals.mjs'
// One row per logical task. Executor receipts outrank runtime dispatch records.
export function phase(x){
  const s=x.state??x.status
  const acceptance=acceptanceOf(x)
  if(acceptance==='reviewing'||s==='reviewing'||(!s&&x.active))return 'running'
  if(['failed','partial','blocked','unverified'].includes(acceptance))return 'attention'
  if(['running','working','busy','queued','dispatching','pending','executing'].includes(s))return 'running'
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
    ...(row.status==='completed'&&row.acceptance?{acceptance:row.acceptance}:{}),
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
// Keep receipts available for diagnostics and direct lookups, off the task board.
export function taskBoard(rows){
  return selectRows(rows.filter(x=>!x.trial&&!['memory','life','observe','session'].includes(x.tool)))
}

export function currentTask(x,now=Date.now()){
  if(x.readOnly)return false
  if(x.group==='running')return true
  const state=x.state??x.status
  if(x.group==='done'||['cancelled','expired','stopped','rejected'].includes(state))return false
  if(state==='draft'||state==='approval'||x.tool==='plan')return true
  if(['paused','waiting','blocked'].includes(state))return !x.at||now-x.at<7*86400000
  // A transport receipt or failed attempt is not a request for user action.
  return false
}

const operations={
  'web.search':'搜索公开资讯','news.search':'查找最新新闻','repositories.search':'搜索代码仓库',
  'subscriptions.list':'查看 FOLO 订阅','timeline.list':'浏览 FOLO 最新资讯','entries.get':'阅读 FOLO 文章',
  'entries.search':'搜索 FOLO 文章','unread.count':'统计 FOLO 未读','entries.markRead':'标记 FOLO 已读',
  'contacts.search':'查找飞书联系人','chats.list':'查看飞书会话','messages.list':'阅读飞书消息',
  'messages.search':'搜索飞书消息','unread.list':'查看飞书未读','documents.read':'阅读飞书文档',
  'calendar.list':'查看飞书日程','tasks.list':'查看飞书任务','messages.reply':'回复飞书消息','messages.send':'发送飞书消息'
}
export function taskName(x){
  for(const candidate of [x.title,x.goal,x.action]){
    if(typeof candidate!=='string')continue
    const text=candidate.trim().split('\n')[0].replace(/\s+/gu,' ')
    if(!text||text===x.id||/^(?:工作|任务|会话)\s*#?\d+$|^(?:(?:codex|herdr|work|mobile|claude|tool|plan|session):|(?:会话|session)\s*(?:id)?[：: ]*)?[a-f0-9-]{8,}$|·\s*[a-f0-9]{4,12}(?: · .*快照)?$/i.test(text))continue
    return [...text].slice(0,80).join('')
  }
  if(x.readOnly)return [x.repository,x.agent||'工作'].filter(Boolean).join(' · ')+' 会话'
  return operations[x.operation]||({web:'网页搜索',feishu:'飞书消息',folo:'FOLO 资讯',work:'工作会话',memory:'记忆整理',reminder:'提醒',compose:'微信消息',wechat:'微信消息',mobile:x.app?'操作'+x.app:'手机操作',plan:'长期计划',session:'接续工作会话'})[x.tool]||x.app||'委派任务'
}

// Whitelist fields for the paired device. No drafts, tool payloads or transcripts.
export function displayState(x){
  if(x.readOnly)return
  if(x.group==='running')return '进行中'
  if(x.group==='done')return '已完成'
  return currentTask(x)?'等你决定':'未完成'
}
export function card(x){
  const {id,group,at,endedAt,tool,workSpace,app,operation,readOnly}=x
  const acceptance=acceptanceOf(x)
  const name=taskName(x)
  return {id,group,at,endedAt,tool,workSpace,...(group&&!readOnly?{displayState:displayState(x)}:{}),...(x.stale?{stale:true,syncedAt:x.syncedAt}:{}),...(x.repository?{repository:x.repository}:{}),title:name,app,operation,readOnly,
    host:x.host||x.progress?.host,agent:x.agent||x.progress?.agent,
    ...(tool==='plan'?{created:x.created,nextAt:x.nextAt,verified:x.verified}:{}),
    state:['replied','delivered','completed','verified'].includes(x.state)&&acceptance?(acceptance==='reviewing'?'running':acceptance):x.state||x.status,detail:tool==='plan'?x.summary||x.status:tool==='work'?x.status:undefined,
    delivery:x.progress?.delivery,acceptance,mirror:x.mirror}
}
