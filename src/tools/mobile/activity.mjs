// Proposals are not device confirmations. Only retain enum values, never page text.
const labels=new Map(Object.entries({
  pick:'选择',tap:'点选',point:'定位',gesture:'手势',scroll:'下翻',scrollBack:'上翻',back:'返回',
  dismiss:'关闭浮层',wait:'等待页面',search:'查找搜索入口',query:'搜索联系人',
  openChat:'进入聊天',keyboard:'切换键盘',inspect:'查看画面',inspectDraft:'核对草稿',type:'输入搜索词',compose:'定位输入框',send:'定位发送按钮',
  verified:'核对气泡',found:'核对聊天页',stop:'停止',ambiguous:'候选不唯一'
}))
const reasons=new Map(Object.entries({
  stale:'页面已变化',ambiguous:'目标不明确',loop:'操作循环',returned:'回到之前页面',
  unchanged:'页面无变化',unavailable:'服务或入口暂不可用',prerequisite:'前置条件未满足',skipped:'步骤跳过'
}))
export const operationLabel=op=>labels.get(op)
export const reasonLabel=code=>reasons.get(code)
export function recordStep(owner,op,at){
  if(!labels.has(op))return
  const trail=owner.activity??=[]
  const last=trail.at(-1)
  if(last?.op===op){last.count++;last.at=at}
  else trail.push({op,at,count:1})
  if(trail.length>8)trail.shift()
  return true
}
export function activitySummary(stats,trail=[],limit){
  const parts=[]
  if(stats?.steps)parts.push('决策 '+stats.steps+' 步')
  if(limit && stats?.steps>=limit)parts.push('已达决策步数上限')
  if(stats?.resumes)parts.push('恢复 '+stats.resumes+' 次')
  const problems=stats?.causes?.map(c=>reasons.get(c)).filter(Boolean)
  if(problems?.length)parts.push('曾遇到'+problems.join('、'))
  const path=trail.slice(-8).filter(x=>labels.has(x.op)).map(x=>labels.get(x.op)+(x.count>1?'×'+x.count:''))
  if(path.length)parts.push('近期尝试 '+path.join(' → '))
  return parts.join(' · ')||undefined
}
