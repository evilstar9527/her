import {createHash} from 'node:crypto'
import {scopesOf} from './projects.mjs'
import {waiting} from './store.mjs'
import {isQuery} from './operations.mjs'

export const digest=value=>createHash('sha256').update(String(value)).digest('hex').slice(0,24)

// A retry can satisfy the same milestone. A later, unrelated success cannot.
export function goalStatus(steps){
  if(!steps.length)return 'unverified'
  const states=steps.map(x=>x.status)
  const active=states.find(s=>waiting.has(s))
  if(active)return active
  const required=new Set(steps.flatMap(x=>x.required??[]))
  const missing=[...required].some(id=>!steps.some(x=>x.stepId===id && x.status==='completed'))
  const plan=[]
  for(const x of steps){
    const used=new Map()
    for(const op of x.plan??[]){
      used.set(op,(used.get(op)||0)+1)
      if(plan.filter(p=>p===op).length<used.get(op))plan.push(op)
    }
  }
  const remaining=plan.slice()
  for(const x of steps)if(x.status==='completed'){
    const i=remaining.indexOf(x.operation)
    if(i>=0)remaining.splice(i,1)
  }
  const failed=steps.filter(x=>x.status!=='completed' && !(plan.includes(x.operation) &&
    !remaining.includes(x.operation) && !x.effect && x.status==='failed'))
  if(!missing&&!remaining.length&&!failed.length){
    const gaps=steps.flatMap(x=>[x.coverage,x.acceptance]).filter(v=>v&&v!=='completed')
    if(gaps.includes('failed'))return 'failed'
    if(gaps.includes('partial'))return 'partial'
    return gaps.length?'unverified':'completed'
  }
  if(states.includes('completed')||states.includes('partial'))return 'partial'
  return states.includes('unverified')?'unverified':states.includes('failed')?'failed':states.at(-1)
}

// A legacy judge can return a bare verdict. Structured reviews must agree
// with their own evidence and explain any accepted substitution.
export function reviewedStatus(review){
  const status=review?.status??review
  if(!['completed','partial','failed'].includes(status))return 'unverified'
  if(status==='completed'&&typeof review==='object'&&review.match!=='exact'&&
    !(review.match==='alternative'&&typeof review.reason==='string'&&review.reason.trim()))return 'unverified'
  return status
}

export function goalProof(steps){
  const required=new Set(steps.flatMap(x=>x.required??[]))
  const done=new Set(steps.filter(x=>x.status==='completed').map(x=>x.stepId))
  return {status:goalStatus(steps),required:required.size,verified:[...required].filter(id=>done.has(id)).length,
    missing:[...required].filter(id=>!done.has(id)),pending:steps.filter(x=>waiting.has(x.status)).length}
}

export function goalMetrics(rows){
  const groups=new Map(),counts={total:0,completed:0,partial:0,failed:0,unverified:0,pending:0,other:0}
  for(const row of rows){
    if(!row.goalId||row.tool==='life'||row.tool==='session'||row.parentGoal||row.autonomous)continue
    if(!groups.has(row.goalId))groups.set(row.goalId,[])
    groups.get(row.goalId).push(row)
  }
  for(const group of groups.values()){
    const s=goalStatus(group)
    counts.total++
    counts[waiting.has(s)?'pending':['completed','partial','failed','unverified'].includes(s)?s:'other']++
  }
  return counts
}

export function independent(requests){
  if(requests.length<2||requests.length>4)throw Error('invalid batch size')
  const resources=new Set()
  for(const r of requests){
    const query=isQuery(r.tool,r.operation)
    if(!(query || r.tool==='selfCheck'&&r.operation==='start'|| r.tool==='observe'||r.tool==='work'&&r.operation==='start'||
      r.tool==='mobile'&&r.operation==='start'||r.tool==='compose'&&r.to&&r.body&&!r.continuation))
      throw Error('requires individual authorization')
    const resource=r.tool==='compose'?'app:微信':r.tool==='mobile'?'app:'+r.app.trim().toLowerCase():
      r.tool==='work'?'work:'+JSON.stringify([...(r.workSpace??[])].sort())+':'+r.goal.trim():
      JSON.stringify([r.tool,r.operation,r.workSpace,r.target,r.query,r.scope,r.topic])
    if(resources.has(resource))throw Error('overlapping requests')
    resources.add(resource)
  }
}

// Live projections only. Notes, appointments and curiosity are evidence of
// intent, never permission to dispatch a task or send a notification.
export function objectives({tasks=[],plans=[],reminders=[],notes=[]},spaces=['personal'],exclude){
  const rows=new Map()
  const add=x=>{if(x.id && x.id!==exclude && !rows.has(x.id))rows.set(x.id,x)}
  if(spaces.length===1&&spaces[0]==='personal'){
    for(const x of reminders)add({id:'follow:'+x.id,origin:'follow',kind:x.kind,state:x.status,goal:x.title,due:x.at})
    for(const x of plans)if(x.state==='active')add({id:x.id,origin:'research',state:x.state,goal:x.goal,next:x.next})
    for(const x of notes)add({id:'note:'+x.id,origin:'memory',kind:x.group,at:x.at,state:'recorded',goal:x.text})
  }
  for(const x of tasks){
    if(x.readOnly||!['running','attention'].includes(x.group))continue
    let labels=x.workSpace
    if(!labels){
      try{labels=x.app?['personal']:scopesOf(x.project)}catch{continue}
    }
    if(!Array.isArray(labels)||!labels.length||!labels.every(s=>spaces.includes(s)))continue
    add({id:x.id,origin:'delegated',state:x.state??x.group,tool:x.tool,goal:x.goal||x.title,next:x.nextAt})
  }
  return [...rows.values()]
}

export function taskIdentity(x){
  return x.taskId||'tool:'+(x.required&&x.stepId?x.stepId:x.goalId)
}
