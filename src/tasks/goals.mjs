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
  const required=steps.find(x=>x.required)?.required||[]
  const missing=required.some(id=>!steps.some(x=>x.stepId===id && x.status==='completed'))
  const plan=steps.find(x=>x.plan?.length)?.plan||[]
  const remaining=plan.slice()
  for(const x of steps)if(x.status==='completed'){
    const i=remaining.indexOf(x.operation)
    if(i>=0)remaining.splice(i,1)
  }
  const failed=steps.filter(x=>x.status!=='completed' && !(plan.includes(x.operation) &&
    !remaining.includes(x.operation) && !x.effect && x.status==='failed'))
  if(!missing&&!remaining.length&&!failed.length){
    const gap=steps.find(x=>x.coverage && x.coverage!=='completed')
    return gap?.coverage??'completed'
  }
  if(states.includes('completed')||states.includes('partial'))return 'partial'
  return states.includes('unverified')?'unverified':states.includes('failed')?'failed':states.at(-1)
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
    for(const x of notes)add({id:'note:'+x.id,origin:'memory',kind:x.group,state:'recorded',goal:x.text})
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
