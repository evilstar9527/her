import {acceptanceOf} from './lifecycle.mjs'
import {latest} from './overview.mjs'

// A task is identified by its stable ID. A run's evidence belongs to that
// run alone. Producers may expose a resumable read goal, never a write body.
export function taskThreads(rows){
  const groups=new Map()
  for(const row of rows){
    if(!groups.has(row.id))groups.set(row.id,[])
    groups.get(row.id).push(row)
  }
  return latest(rows).map(current=>{
    const past=groups.get(current.id).filter(r=>r.runId!==current.runId)
      .sort((a,b)=>b.at-a.at).slice(0,3).reverse()
    if(!past.length)return current
    const previousRuns=past.map(r=>({runId:r.runId,state:r.state,at:r.at}))
    const priorGoals=current.resumable && current.goal?
      past.filter(r=>r.resumable && r.goal).map(r=>r.goal.slice(0,200)):[]
    return {...current,previousRuns,...(priorGoals.length?{priorGoals}:{})}
  })
}

export function recentTasks(board,dialog,now=Date.now()){
  const time=x=>x.endedAt??x.at
  return (board?.items||[]).filter(x=>!x.readOnly && (x.app||x.tool) &&
    now-time(x)<1800000).sort((a,b)=>time(b)-time(a)).slice(0,6).reverse().map(x=>({
      id:x.id,runId:x.runId,at:x.at,endedAt:x.endedAt,app:x.app||x.tool,action:x.action||x.operation,
      workSpace:x.workSpace,state:x.state,acceptance:acceptanceOf(x),
      previousRuns:x.previousRuns,priorGoals:x.priorGoals,goal:x.resumable?x.goal?.slice(0,240):undefined,
      recipient:dialog?.context?.(x.id)?.recipient,receipt:x.data?.status,execution:x.execution,
      resultCount:x.resultCount,retryAt:x.retryAt
    }))
}
