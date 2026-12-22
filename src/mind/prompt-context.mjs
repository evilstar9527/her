// Project data onto the current model request. Never change validation schemas,
// memory, user text, tool receipts or the history stored by the caller.
export function wireTools(tools){
  const shared=new Set()
  function project(schema,key){
    if(!schema)return schema
    const copy={...schema}
    if(schema.properties)copy.properties=Object.fromEntries(Object.entries(schema.properties).map(([k,v])=>[k,project(v,k)]))
    if(schema.items)copy.items=project(schema.items,'item')
    if(schema.description){
      const fingerprint=key+'\n'+schema.description
      if(shared.has(fingerprint))delete copy.description
      else shared.add(fingerprint)
    }
    return copy
  }
  return tools.map(t=>({...t,function:{...t.function,parameters:project(t.function.parameters,'parameters')}}))
}

export function plannerState(state){
  if(!state.context)return state
  const {dialogue,...context}=state.context
  // dialogue is rendered as role-tagged turns by the caller. Other views of
  // the same tasks may contain distinct permissions or references; only drop
  // exact duplicates and keep the live view first.
  if(Array.isArray(context.currentTasks)&&Array.isArray(context.recentTasks)){
    const live=new Set(context.currentTasks.map(x=>JSON.stringify(x)))
    context.recentTasks=context.recentTasks.filter(x=>!live.has(JSON.stringify(x)))
  }
  return {...state,context}
}

// When the planner sees the same substantial read response more than once,
// keep the newest full evidence and keep the original call/response pairing.
export function wireHistory(messages){
  const seen=new Map()
  return messages.slice().reverse().map(m=>{
    if(m.role!=='tool'||!m.tool_call_id||typeof m.content!=='string'||m.content.length<600)return m
    if(seen.has(m.content))return {...m,content:JSON.stringify({identicalResultAt:seen.get(m.content)})}
    seen.set(m.content,m.tool_call_id)
    return m
  }).reverse()
}
