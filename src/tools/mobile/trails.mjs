import {controls} from './routes.mjs'
import {createHash} from 'node:crypto'
import {join} from 'node:path'
import {readJSON,writeFileAtomic} from '../../infrastructure/util.mjs'
import {strength,reinforce,retain} from './recency.mjs'

export const fingerprint=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0,24)
const token=s=>typeof s==='string' && s.length===24 && [...s].every(c=>'0123456789abcdef'.includes(c))
const valid=e=>token(e?.from)&&token(e.to)&&token(e.via)&&e.from!==e.to

// The phone and the OCR adapter share a transition journal. Store only generic navigation labels, never
// coordinates, message text, destination names or unverified proposals.
export function trail(dir,app,scope,clock=Date.now){
  const file=join(dir,'navigation-trails.json'),task=scope?.runId?scope.id:fingerprint([app,scope])
  function load(){
    const rows=readJSON(file,[])
    return Array.isArray(rows)?rows.filter(e=>valid(e)&&e.at<=clock()&&strength(e,clock())>0):[]
  }
  const known=task?load().filter(e=>e.app===fingerprint(app) && e.task===task):[]
  // Include ambiguous forks when checking old records. A fork may have
  // been resolved on the handset before the first remote observation.
  const activeRows=known.filter(e=>strength(e,clock())>=0.25)
  function cyclic({from,to}){
    const reached=new Set([to])
    for(const node of reached){
      if(node===from)return true
      for(const row of activeRows)if(row.from===node)reached.add(row.to)
    }
    return false
  }
  const edges=[]
  for(const from of new Set(known.map(e=>e.from))){
    const active=known.filter(e=>e.from===from && strength(e,clock())>=0.25)
    if(active.length===1 && !cyclic(active[0])){
      const {via,to}=active[0]
      edges.push({from,via,to})
    }
  }
  let pending,closed=false,cycles=0,revoked=0
  const observed=[],rejected=new Set(),missed=new Set(),hits=new Set()
  // Device replay and planner taps are a single chronological walk.
  function append(edge){
    const cycle=observed.findIndex(e=>e.from===edge.to)
    if(cycle>=0){
      cycles++
      for(const e of [...observed.splice(cycle),edge]){
        missed.add(e.from)
        rejected.add(e.from)
        if(hits.delete(e.from))revoked++
      }
      return
    }
    rejected.delete(edge.from)
    observed.push(edge)
  }
  function see(frame,skipped=false){
    if(closed||!pending)return
    const {from,via,label}=pending
    pending=undefined
    if(skipped || !token(frame) || frame===from){rejected.add(from);return}
    append({from,via,to:frame,label})
  }
  function choose(from,via,name){
    if(!closed && token(from)&&token(via))pending={from,via,label:typeof name==='string' && controls.test(name)?name:undefined}
  }
  function report(from,success){
    const edge=edges.find(e=>e.from===from)
    if(!edge || hits.has(from))return
    if(success){hits.add(from);append(edge)}
    else {missed.add(from);rejected.add(from)}
  }
  function finish(success){
    if(closed)return
    closed=true
    if(!rejected.size && (!success || (!hits.size&&!observed.length)))return
    const rows=load()
    for(const row of rows)if(row.task===task && (missed.has(row.from)||rejected.has(row.from)))row.weight=0
    if(success){
      const learned=new Set()
      const id=task??fingerprint([app,...(scope?.search?['search']:[]),observed.map(e=>[e.from,e.via,e.to])])
      const labels=observed.map(e=>e.label).filter(Boolean).slice(0,8)
      const meta=scope?.runId?{runId:scope.runId,...(scope.search?{search:true}:{}),labels:labels.length?labels:known[0]?.labels}:{}
      for(const e of observed){
        if(rejected.has(e.from)||learned.has(e.from))continue
        learned.add(e.from)
        const i=rows.findIndex(r=>r.task===id && r.from===e.from && r.via===e.via && r.to===e.to)
        const old=i<0?undefined:rows.splice(i,1)[0]
        rows.push({from:e.from,via:e.via,to:e.to,app:fingerprint(app),task:id,...meta,...reinforce(old,clock())})
      }
    }
    try{writeFileAtomic(file,JSON.stringify(retain(rows)),0o600)}catch{}
  }
  function drain(){
    const delta={cycles,revoked}
    cycles=revoked=0
    return delta
  }
  return {edges,see,choose,report,finish,drain}
}

// Offer paths to the planner. Verified history supplies examples, never lookup keys.
export function candidates(dir,app,plan,history){
  if(!plan.readOnly || plan.resume || plan.diagnostic || plan.creator)return []
  const rows=readJSON(join(dir,'navigation-trails.json'),[])
  if(!Array.isArray(rows))return []
  const current=history.filter(h=>h.app===app && h.state==='verified' && h.goal && h.goal.length<=300)
  const options=new Map()
  for(const r of rows.slice().reverse()){
    if(!!r.search!==!!plan.query||!valid(r)||!token(r.task)||r.app!==fingerprint(app)||strength(r,Date.now())<0.25||options.has(r.task))continue
    const h=r.runId && current.find(h=>h.runId===r.runId)
    const labels=Array.isArray(r.labels)?r.labels.filter(x=>typeof x==='string' && controls.test(x)).slice(0,8):[]
    if(plan.query){
      if(labels.length)options.set(r.task,{id:r.task,description:{navigation:labels,search:true}})
      if(options.size===6)break
      continue
    }
    if(h || labels.length)options.set(r.task,{id:r.task,description:{navigation:labels,example:h?.goal}})
    if(options.size===6)break
  }
  return [...options.values()]
}

// A changed page may still expose the old control. Only a current, unique
// handle is a hint; a model must inspect the whole frame before using it.
export function recovery(edges,frame,nodes){
  if(!edges.length || !Array.isArray(frame?.handles) || !Array.isArray(nodes))return
  const missed=new Set((Array.isArray(frame.results)?frame.results:[]).filter(r=>r?.ok===false).map(r=>r.from))
  const hints=[]
  for(const {from,via} of edges){
    if(!token(via)||missed.has(from))continue
    const id=frame.handles.indexOf(via)
    if(id<0 || frame.handles.lastIndexOf(via)!==id || !nodes[id]?.ops?.includes('tap'))continue
    if(!hints.includes(id))hints.push(id)
  }
  if(hints.length||missed.size)return {visible:hints,diverged:missed.size>0}
}
