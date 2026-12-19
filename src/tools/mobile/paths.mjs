import {strength,reinforce} from './recency.mjs'
import {ActionTreeNode} from './vendor/MobiAgent/tree.mjs'
import {readJSON,writeFileAtomic} from '../../infrastructure/util.mjs'

// Persist only the closed vocabulary of navigation labels. Search input and
// query submission delimit a segment. Never replay writes, content or points.
export function paths(file,task,controls,clock){
  const saved=readJSON(file,[])
  const valid=s=>typeof s==='string' && controls.test(s)
  const rows=Array.isArray(saved)?saved.filter(r=>r && /^[a-f0-9]{24}$/.test(r.task) &&
    r.at>clock()-90*86400000 && Array.isArray(r.path) && r.path.length<=24 &&
    r.path.every(valid)).slice(-128):[]
  const root=new ActionTreeNode()
  for(const row of rows){
    if(row.task!==task)continue
    // A task can start in the middle of a previous route. Index suffixes
    // too, but never infer that the skipped actions happened in this run.
    for(let start=0;start<row.path.length;start++){
      let node=root
      for(const label of row.path.slice(start))node=node.addChild(label,row.task)
    }
  }
  let prefix=[],pending,attempt
  const rejected=new Set()
  const completed=[]
  function reset(){
    if(prefix.length)completed.push(prefix)
    prefix=[]
  }
  function observe(view,state,skipped){
    attempt=pending
    if(pending){
      if(!skipped && state!==pending.state && !view.some(n=>n.label===pending.label && n.ops.includes('tap'))){
        prefix.push(pending.label)
      }else if(!skipped)prefix=[]
      pending=null
    }
    const candidates=[]
    // Fall back to a shorter suffix after a detour or a warm start.
    for(let i=0;i<=prefix.length;i++){
      let node=root
      for(const label of prefix.slice(i))node=node?.edges.get(label)?.to
      if(!node)continue
      for(const [label,to] of node.getCachedAction(task)){
        const hits=view.filter(n=>n.label===label && n.ops.includes('tap'))
        if(hits.length!==1)continue
        if(rejected.has(label))continue
        const route=[label]
        let cursor=to
        while(route.length<5){
          const next=cursor.getCachedAction(task)
          if(next.length!==1)break
          route.push(next[0][0])
          cursor=next[0][1]
        }
        const segment=[...prefix.slice(i),label]
        const priority=rows.filter(row=>row.task===task && row.path.some((_,at)=>
          segment.every((part,j)=>row.path[at+j]===part))).reduce((n,row)=>n+strength(row,clock()),0)
        if(priority<=0)continue
        candidates.push({id:hits[0].id,route,matched:prefix.length-i,priority:Math.round(priority*100)/100})
      }
      if(candidates.length)break
    }
    return {candidates:candidates.sort((a,b)=>b.priority-a.priority).slice(0,4).map(({priority,...candidate})=>candidate),record(action){
      const n=view.find(n=>n.id===action.id)
      if(action.op==='tap' && valid(n?.label) && n.ops.includes('tap') &&
          view.filter(x=>x.label===n.label).length===1)pending={state,label:n.label,id:n.id,segment:[...prefix,n.label]}
      else reset()
    }}
  }
  function assess(edge){
    if(attempt && edge.op==='tap' && edge.id===attempt.id &&
       edge.assessment==='blocked' && ['unchanged','returned'].includes(edge.result)){
      // Penalize only the traversed branch, not a different path that
      // happens to use the same label. Do not refresh its last-use time.
      const {label,segment}=attempt
      rejected.add(label)
      let changed=false
      for(const row of rows){
        if(row.task!==task || !row.path.some((_,i)=>segment.every((s,j)=>row.path[i+j]===s)))continue
        row.weight=Math.max(0,(row.weight??1)-1)
        changed=true
      }
      if(changed)try{writeFileAtomic(file,JSON.stringify(rows),0o600)}catch{}
    }
    attempt=undefined
    if(edge.assessment==='blocked' || edge.result==='returned')prefix=[]
  }
  function finish(success){
    if(!success)return
    reset()
    const seen=new Set()
    for(const path of completed){
      const key=JSON.stringify(path)
      if(seen.has(key))continue
      seen.add(key)
      if(!path.length || path.length>24)continue
      const i=rows.findIndex(r=>r.task===task && JSON.stringify(r.path)===JSON.stringify(path))
      const prior=i>=0?rows.splice(i,1)[0]:undefined
      rows.push({task,path,...reinforce(prior,clock())})
    }
    if(completed.length)try{writeFileAtomic(file,JSON.stringify(rows.slice(-128)),0o600)}catch{}
  }
  return {observe,assess,finish}
}
