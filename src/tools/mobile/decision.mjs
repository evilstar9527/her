import {structure} from './observation.mjs'
// Only a bounded projection leaves the page worker. The unabridged local
// trace and action allowlist remain authoritative when applying the answer.
export function decisionInput(input){
  if(!Array.isArray(input.nodes))return input
  const {history=[],allowed,previous,...rest}=input
  const attemptedActions=[...new Set(history.filter(h=>['cart','checkout','freeOption','type','search'].includes(h.op)).map(h=>h.op))]
  return {...rest,attemptedActions,history:history.slice(-5),
    allowed:allowed.map(([op,id])=>[op,id]),
    ...(previous?{previous:{app:previous.app,goal:previous.goal?.slice?.(0,180),summary:previous.summary?.slice?.(0,160)}}:{})}
}

export function transition(previous,state,view,skipped){
  if(!previous)return
  if(skipped)return '控件在执行前变化，重新看当前页面。'
  if(previous.state===state)return '页面暂未变化，检查是否仍在加载，避免重复点击。'
  if(!previous.expected)return
  return view.some(n=>n.label.includes(previous.expected))?
    '上一步预期的文字已出现，重新核对目标。':'页面有变化但未找到预期文字，核对当前页，必要时改走其他入口。'
}

// Layout is evidence for choosing a node, never an action or a coordinate
// supplied to the device. Keep original IDs even if visual order differs.
export function layout(nodes,truncated=false){
  const positions=[]
  for(const [id,n] of nodes.entries()){
    const b=n.box
    if(!Array.isArray(b)||b.length!==4||!b.every(x=>Number.isInteger(x)&&x>=0&&x<=100)||
        b[2]<b[0]||b[3]<b[1])continue
    const group=Number.isInteger(n.group)&&n.group>=0&&n.group<nodes.length?n.group:null
    positions.push([id,...b,group,...(n.selected===true?['selected']:[]),...(n.focused===true?['focused']:[])])
  }
  if(!positions.length)return
  const hierarchy=structure(nodes,positions)
  return {...(hierarchy?{hierarchy}:{}),truncated:truncated===true,positions:positions.sort((a,b)=>a[2]-b[2]||a[1]-b[1])}
}
