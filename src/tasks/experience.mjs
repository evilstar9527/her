import {waiting} from './store.mjs'
import {isQuery} from './operations.mjs'

// Only verified outcomes affect route preference. Keep the order, not the
// arguments, of successful read/recovery sequences in the same workspace.
export function lessons(history,reviews={},now=Date.now()){
  const routes=new Map(),prior=new Map()
  for(const x of history){
    const scope=(x.workSpace||[]).slice().sort().join('/')
    const path=[x.tool,x.operation,scope].filter(Boolean).join('/')
    const item=routes.get(path)??{path,verified:0,total:0,recovered:0,uncertain:0}
    const review=reviews[x.parentGoal]??reviews[x.goalId]
    const ok=x.accepted!==false && x.status==='completed' && (review==='correct'||!review&&(!x.coverage||x.coverage==='completed'))
    const weight=2**(-Math.max(0,now-(x.at??now))/(30*86400000))
    item.weight=(item.weight??0)+weight
    item.success=(item.success??0)+(ok?weight:0)
    item.lastUse=x.at??now
    if(!ok&&['scope','auth','identity','offline','unavailable','stale_ref','invalid_result'].includes(x.error)){
      const failures=item.failures??={}
      failures[x.error]=(failures[x.error]??0)+1
    }
    item.total++
    item.verified+=Number(ok)
    item.uncertain+=Number(!ok && ['partial','unverified'].includes(x.status))
    if(ok && (x.replanned||x.attempts>1))item.recovered++
    const key=(x.parentGoal||x.goalId||x.stepId)+':'+scope
    const previous=x.required||x.parallel?null:prior.get(key)
    if(previous && (x.parentGoal||x.goalId) && (x.at??now)>=previous.at && (x.parentGoal||(x.at??now)-previous.at<86400000) && previous.path!==path && !x.effect && ok && !previous.effect){
      const kind=previous.ok?'followedBy':'recoveredWith'
      const pairs=previous.item[kind]??={}
      pairs[path]=(pairs[path]||0)+1
    }
    if(x.required||x.parallel)prior.delete(key)
    else prior.set(key,{at:x.at??now,path,item,ok,effect:x.effect})
    routes.delete(path)
    routes.set(path,item)
  }
  return [...routes.values()].sort((a,b)=>b.weight-a.weight).slice(0,12)
    .map(({weight,success,lastUse,...route})=>({...route,
      recentSuccess:Math.round(100*success/weight),daysAgo:Math.floor((now-lastUse)/86400000)}))
}

// A transition is an observation, never a replayable command. Only independent
// goals vote, once each. Repeated attempts inside one goal are a cost.
const contextKey=x=>JSON.stringify([x.workSpace?.slice().sort(),x.tool,x.operation,x.status,
  x.error?.code??x.error??null,x.resultCount===0])
export function transitionIndex(runs,now){
  const index=new Map()
  for(const run of runs){
    if(waiting.has(run.status)||run.status==='cancelled'||run.assisted||
        run.steps.some(s=>s.parallel||s.required))continue
    const seen=new Set()
    for(let i=1;i<run.steps.length;i++){
      const from=run.steps[i-1],to=run.steps[i]
      if(!isQuery(from.tool,from.operation)||!isQuery(to.tool,to.operation)||from.effect||to.effect||
        from.workSpace?.length!==1||to.workSpace?.length!==1||from.workSpace[0]!==to.workSpace[0]||
        from.status==='unverified'||waiting.has(from.status)||to.at<(from.endedAt??from.at))continue
      const key=contextKey(from),path=to.tool+'.'+to.operation
      if(seen.has(key+path))continue
      seen.add(key+path)
      if(!index.has(key))index.set(key,new Map())
      const options=index.get(key)
      const item=options.get(path)??{tool:to.tool,operation:to.operation,total:0,verified:0,weight:0,success:0,cost:0}
      const weight=2**(-Math.max(0,now-to.at)/(30*86400000))
      item.total++
      item.weight+=weight
      if(run.status==='completed'&&to.status==='completed'){
        item.verified++
        item.success+=weight
        item.cost+=weight*(run.steps.length-i)
      }
      options.set(path,item)
    }
  }
  return from=>{
    if(!from)return []
    return [...(index.get(contextKey(from))?.values()??[])].map(x=>({
      tool:x.tool,operation:x.operation,total:x.total,verified:x.verified,
      score:Number(((1+x.success)/(2+x.weight)).toFixed(3)),
      remainingSteps:x.success?Number((x.cost/x.success).toFixed(2)):null
    })).sort((a,b)=>b.score-a.score||(a.remainingSteps??Infinity)-(b.remainingSteps??Infinity)).slice(0,4)
  }
}
export function matchAdvice(options,r){
  if(!options?.length||!isQuery(r.tool,r.operation))return
  const best=options.find(x=>x.verified)
  if(!best)return
  return best.tool===r.tool&&best.operation===r.operation?'matched':'other'
}

// The adapter supplies equivalent implementations of a read. Never rank
// mutations, user-supplied arguments or CLI flags. Score the final outcome,
// not simply whether the transport returned 200.
const routeKey=(x,name)=>JSON.stringify([x.workSpace,x.tool,x.operation,name])
export function adapterIndex(runs,now){
  const scores=new Map()
  for(const run of runs){
    if(run.assisted||waiting.has(run.status)||run.status==='cancelled')continue
    for(const x of run.steps){
      if(!isQuery(x.tool,x.operation)||!x.adapters?.length)continue
      for(const [i,name] of x.adapters.entries()){
        const key=routeKey(x,name)
        const s=scores.get(key)??{weight:0,passed:0,recent:[]}
        const weight=2**(-Math.max(0,now-x.at)/(30*86400000))
        s.weight+=weight
        // A valid page can be useful even when the request needs more pages.
        // Give transport evidence partial credit, never an accepted goal.
        if(i===x.adapters.length-1&&!['wrong','duplicate'].includes(run.feedback)){
          if(x.status==='completed'&&run.status==='completed')s.passed+=weight
          else if(['completed','partial'].includes(x.status))s.passed+=weight/2
        }
        // Treat consecutive, recent failures as a temporary degradation.
        // Leave every equivalent read route eligible as a fallback.
        if(now-x.at<1800000&&x.at<=now){
          s.recent.push({at:x.at,ok:i===x.adapters.length-1&&['completed','partial'].includes(x.status)})
          s.recent.sort((a,b)=>b.at-a.at)
          s.recent.length=Math.min(2,s.recent.length)
        }
        scores.set(key,s)
      }
    }
  }
  return (r,name)=>{
    const s=scores.get(routeKey(r,name))
    if(!s)return
    const base=(s.passed+1)/(s.weight+2)
    return s.recent.length===2&&s.recent.every(x=>!x.ok)?base*0.2:base
  }
}
