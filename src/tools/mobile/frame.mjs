import {filterElements} from './vendor/mobilerun/filter.mjs'

// One projection for planning, visual grounding and recovery. Device IDs
// never change. The original frame still owns validation and receipts.
export function projectFrame(input){
  const {layout,nodes,allowed}=input
  if(!layout?.positions || !nodes || !allowed)return input
  const kept=filterElements(nodes,layout.positions)
  if(!kept.length || kept.length===nodes.length)return input
  const ids=new Set(kept.map(n=>n.id))
  const result={...input,nodes:kept,allowed:allowed.filter(([,id])=>ids.has(id)),
    layout:projectLayout(layout,ids)}
  if(input.lessons)result.lessons=input.lessons.filter(h=>ids.has(h.id))
  if(input.suggestedEntry!=null && !ids.has(input.suggestedEntry))delete result.suggestedEntry
  return result
}

function projectLayout(layout,ids){
  if(!layout)return {}
  const visible=id=>ids.has(id)
  const out={...layout,positions:layout.positions.filter(([id])=>visible(id))}
  if(layout.hierarchy){
    const {roles,siblings}=layout.hierarchy
    out.hierarchy={roles:Object.fromEntries(Object.entries(roles).filter(([id])=>visible(Number(id)))),
      siblings:siblings.map(row=>row.filter(visible)).filter(g=>g.length>1)}
  }
  if(layout.groups)out.groups=layout.groups.map(g=>g.filter(visible)).filter(g=>g.length>1)
  if(layout.changes){
    const {added,changed,removed}=layout.changes
    out.changes={added:added.filter(visible),changed:changed.filter(visible),removed}
  }
  return out
}

// A visual hint may identify a device-issued control, never mint an action.
export function grounding(view,layout){
  const choices=view.filter(n=>n.ops.length)
  return {controls:choices,...projectLayout(layout,new Set(choices.map(n=>n.id)))}
}

// Compare unique controls, not transient array indexes. Raw labels remain
// inside this worker. Both models see only references to the current frame.
export function scene(){
  let previous
  return (nodes,layout)=>{
    if(!layout){previous=undefined;return}
    const groups=new Map(),current=new Map(),added=[],changed=[]
    const labels=new Map(nodes.map(n=>[n.id,n.label]))
    for(const [id,,,,,group,...flags] of layout.positions){
      if(group!=null){
        if(!groups.has(group))groups.set(group,[])
        groups.get(group).push(id)
      }
      const key=labels.get(id)
      if(key)current.set(key,current.has(key)?null:{id,state:flags.join(',')})
    }
    if(previous){
      for(const [label,n] of current){
        if(!n)continue
        if(!previous.has(label))added.push(n.id)
        else if(previous.get(label) && previous.get(label).state!==n.state)changed.push(n.id)
      }
      const removed=[...previous.keys()].filter(k=>!current.has(k)).length
      layout.changes={added:added.slice(0,16),changed:changed.slice(0,16),removed}
    }
    previous=current
    layout.groups=[...groups.values()].filter(g=>g.length>1).slice(0,20)
  }
}
