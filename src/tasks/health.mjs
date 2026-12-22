import {executions} from './growth.mjs'
import {waiting,recoveryMode} from './lifecycle.mjs'

const day=86400000
function percentiles(ms){
  ms.sort((a,b)=>a-b)
  const at=q=>ms[Math.ceil(ms.length*q)-1]??null
  return {samples:ms.length,p50Ms:at(.5),p95Ms:at(.95)}
}

// One sample per logical goal. An observed message echo measures transport,
// never the completion of the work in that conversation.
export function runtimeHealth(rows,now=Date.now(),reviews={}){
  const goals=executions(rows,reviews).filter(g=>g.at>=now-day&&g.at<=now)
  const recovery={}
  const counts={},durations=[],byTool={},delivery={cancelled:0,queued:0,sent:0,unknown:0,rejected:0,consumed:0}
  let blocked=0,stale=0
  for(const g of goals){
    const last=g.steps.findLast(x=>!x.parentGoal)
    if(last&&(waiting.has(last.status)||last.status==='unverified'||last.delivery)){
      const mode=recoveryMode(last)
      recovery[mode]=(recovery[mode]??0)+1
    }
    if(g.category==='session'){
      for(const row of g.steps)if(Object.hasOwn(delivery,row.delivery))delivery[row.delivery]++
      continue
    }
    counts[g.status]=(counts[g.status]??0)+1
    blocked+=g.blocked
    if(waiting.has(g.status)&&g.steps.some(s=>s.deadline<now))stale++
    if(g.status!=='completed')continue
    const end=Math.max(...g.steps.map(s=>s.endedAt??s.updatedAt??0))
    if(end<g.at||end>now)continue
    durations.push(end-g.at)
    const samples=byTool[g.category]??=[]
    samples.push(end-g.at)
  }
  return {windowMs:day,counts,recovery,blocked,stale,delivery,completion:percentiles(durations),
    byTool:Object.fromEntries(Object.entries(byTool).map(([k,v])=>[k,percentiles(v)]))}
}
