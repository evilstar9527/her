import {createHash} from 'node:crypto'
import {readJSON,writeFileAtomic} from '../../infrastructure/util.mjs'
import {controls} from './routes.mjs'

export const causes=new Set(['prerequisite','stale','ambiguous','loop','unavailable','unchanged','returned','skipped'])
const checks=new Set(['minimum','availability','price','quantity','identity','permission','freshness','destination'])
const mode='visualRead'
const day=86400000
const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex').slice(0,24)

// Index by generic landmarks and capabilities only. Never fingerprint dynamic
// content. Resolve each hint against a unique, currently allowed navigation ID.
export function lessons(file,scope,clock=Date.now){
  function load(){
    const raw=readJSON(file,[])
    return Array.isArray(raw)?raw.filter(r=>r && typeof r.key==='string' && /^[a-f0-9]{24}$/.test(r.key) &&
      ((typeof r.label==='string' && controls.test(r.label)) || checks.has(r.check) || r.mode===mode) && r.at>clock()-60*day && r.at<=clock() &&
      (r.result==='verified'||causes.has(r.result))).slice(-512):[]
  }
  const family=digest(scope)
  const rows=load(),passed=new Map(),failed=new Set()
  let candidate,arrival
  let available=new Map(),pending,hints=[],pageKey
  function save(entries){
    if(!entries.length)return
    try{writeFileAtomic(file,JSON.stringify([...load(),...entries].slice(-512)),0o600)}catch{}
  }
  function prepare(input){
    available=new Map()
    hints=[]
    pageKey=undefined
    const {nodes,allowed,layout}=input
    if(layout?.truncated)return
    const labels=nodes.filter(n=>controls.test(n.label)).map(n=>n.label).sort()
    if(new Set(labels).size<2)return
    // Generic landmarks survive changing counts, promotions and list order.
    // Neighbouring screens can offer hints, never a fast-path action.
    const anchors=[...new Set(labels)].slice(0,24).map(digest)
    const key=digest([scope,labels,[...new Set(allowed.map(([op])=>op))].sort()])
    pageKey=key
    if(rows.some(r=>r.key===key && r.mode===mode && r.result==='verified'))input.preferVision=true
    const warnings=rows.filter(r=>r.key===key && checks.has(r.check)).slice(-8)
    if(warnings.length){
      input.checks=[...new Set(warnings.map(r=>r.check))]
      delete input.suggestedEntry
    }
    for(const [op,id] of allowed){
      if(op!=='tap')continue
      const label=nodes.find(n=>n.id===id)?.label
      if(!label || labels.indexOf(label)<0 || labels.indexOf(label)!==labels.lastIndexOf(label))continue
      available.set(id,{key,label,family,anchors})
      const exact=rows.filter(r=>r.key===key && r.label===label)
      const related=!exact.length && anchors.length>=3
      const prior=(related?rows.filter(r=>{
        if(r.family!==family || r.label!==label || !Array.isArray(r.anchors))return false
        const shared=anchors.filter(a=>r.anchors.includes(a)).length
        return shared>=3 && shared/Math.max(anchors.length,r.anchors.length)>=0.75
      }):exact).slice(-8)
      if(!prior.length)continue
      const wins=prior.filter(x=>x.result==='verified').length
      const last=prior.at(-1).result
      const score=prior.reduce((n,x)=>n+(x.result==='verified'?1:-2)*Math.pow(0.5,(clock()-x.at)/(14*day)),0)
      hints.push({id,...(related?{related:true}:{}),wins,failures:prior.length-wins,last,score:Math.round(score*100)/100})
    }
    hints.sort((a,b)=>b.score-a.score)
    if(!hints.length)return
    input.lessons=hints.slice(0,6)
    const suspect=id=>hints.some(h=>h.id===id && (h.last!=='verified'||h.score<=0))
    if(suspect(input.suggestedEntry))delete input.suggestedEntry
    if(input.routes)input.routes=input.routes.filter(r=>!suspect(r.id))
    const best=hints[0]
    if(!best.related && !input.checks && best.wins>=2 && best.failures===0 && best.score>1 && !failed.size &&
        (!hints[1] || hints[1].score<best.score))input.suggestedEntry??=best.id
  }
  function warn(check,cause){
    if(!pageKey || !checks.has(check) || !causes.has(cause))return
    if(rows.some(r=>r.key===pageKey && r.check===check && clock()-r.at<day))return
    const row={key:pageKey,check,result:cause,at:clock()}
    rows.push(row)
    save([row])
  }
  function record(action){
    pending=action.op==='tap'?available.get(action.id):undefined
    return !!pending && hints.slice(0,6).some(h=>h.id===action.id && h.last==='verified' && h.score>0)
  }
  function assess(edge,cause){
    const item=pending
    pending=undefined
    if(!item || edge?.op!=='tap')return
    if(['prerequisite','unavailable','ambiguous','stale'].includes(cause))return
    const k=item.key+':'+item.label
    if(edge.result==='new' && edge.assessment==='advanced' && !failed.has(k))passed.set(k,item)
    if(edge.assessment!=='blocked' || !['unchanged','returned'].includes(edge.result))return
    passed.delete(k)
    if(failed.has(k))return
    failed.add(k)
    const row={...item,at:clock(),result:causes.has(cause)?cause:edge.result}
    rows.push(row)
    save([row])
  }
  // A visual answer can finish before another planner assessment. Stage
  // the last observed transition until the handset accepts this exact frame.
  function readEvidence(last){
    candidate=pageKey
    arrival=last?.op==='tap' && last.result==='new' && !last.assessment?pending:undefined
  }
  function stale(){candidate=arrival=undefined}
  function verify(){
    if(arrival && arrival===pending){
      const k=arrival.key+':'+arrival.label
      if(!failed.has(k))passed.set(k,arrival)
    }
    if(candidate && !rows.some(r=>r.key===candidate && r.mode===mode && clock()-r.at<day))
      save([{key:candidate,mode,result:'verified',at:clock()}])
    stale()
    save([...passed.values()].map(item=>({...item,at:clock(),result:'verified'})))
    passed.clear()
  }
  return {prepare,record,assess,verify,warn,readEvidence,stale}
}
