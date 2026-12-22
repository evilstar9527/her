import {execFile} from 'node:child_process'
import {join} from 'node:path'
import {STATE_DIR} from '../../infrastructure/config.mjs'

// OCR is advisory. Absence, timeout and ambiguous matches never mint actions.
export function recognize(image){
  return new Promise(resolve=>{
    const child=execFile(join(STATE_DIR,'voice','screen-text'),[],{timeout:1800,maxBuffer:65536},(error,out)=>{
      try{resolve(error?[]:JSON.parse(out))}catch{resolve([])}
    })
    child.stdin.on('error',()=>{})
    child.stdin.end(Buffer.from(image,'base64'))
  })
}

export function telemetry(driver){
  if(driver?.version!==1)return
  const {method,result,changedWindow,isolated,connected}=driver
  if(!['none','workspace','node','gesture'].includes(method) ||
     !['initial','accepted','rejected','cancelled','mismatch','timeout'].includes(result))return
  return {method,result,changedWindow:changedWindow===true,isolated:isolated===true,connected:connected===true}
}

// Preserve Android IDs. Containment and shared click targets are independent.
export function structure(nodes,positions=[]){
  const families=new Map(),roles={}
  for(const [id] of positions){
    const {parent,role}=nodes[id]
    if(Number.isInteger(parent) && parent>0 && parent<=1500){
      if(!families.has(parent))families.set(parent,[])
      families.get(parent).push(id)
    }
    if(['editor','button','toggle','list'].includes(role))roles[id]=role
  }
  const siblings=[...families.values()].filter(g=>g.length>1)
  if(siblings.length || Object.keys(roles).length)return {siblings,roles}
}

export function fusion(lines,positions=[],controls=[]){
  const result=[]
  for(const {text,box} of Array.isArray(lines)?lines.slice(0,96).filter(Boolean):[]){
    if(typeof text!=='string' || !text.trim() || text.length>64 ||
       !Array.isArray(box) || box.length!==4 || !box.every(v=>Number.isInteger(v)&&v>=0&&v<=100))continue
    const [l,t,r,b]=box
    if(l>=r || t>=b)continue
    const hits=positions.filter(([,x,y,u,v])=>x*2<l+r && l+r<u*2 && y*2<t+b && t+b<v*2)
    const control=hits.length===1 && controls.find(n=>n.id===hits[0][0])
    // No inferred ID when nested/overlapping hit areas compete.
    if(control && control.label===text)continue
    result.push({box,text,...(control?{near:control.id}:{})})
    if(result.length>=32)break
  }
  return result
}

// A vision-only trial proposes a location, not a clickable capability.
// Exactly one current device control must cover it, even in this arm.
export function resolvePoint(point,positions,controls,op='tap'){
  if(!Array.isArray(point)||point.length!==2||
     !point.every(n=>Number.isInteger(n)&&n>0&&n<1000))return
  const [x,y]=point
  const hits=positions.filter(([id,l,t,r,b])=>l*10<x && x<r*10 && t*10<y && y<b*10 &&
    controls.some(n=>n.id===id && n.ops.includes(op)))
  if(hits.length===1)return hits[0][0]
}

// Keep the last navigation proposals visible even across long render waits.
// No text, coordinates, images or write arguments survive in this journal.
export function rememberProposal(history,stage,proposal){
  const previous=history.at(-1)
  if(proposal==='wait' && previous?.proposal==='wait' && previous.stage===stage)
    return [...history.slice(0,-1),{stage,proposal,count:(previous.count??1)+1}]
  return [...history,{stage,proposal}].slice(-5)
}

export function visualFeedback(history){
  const last=history?.at(-1)
  if(last?.proposal!=='wait')return
  return {observations:last.count??1,previous:history.findLast(h=>h.proposal!=='wait')?.proposal,
    instruction:'重新阅读完整截图。此前等待未产生操作。识别页面用途、可见的输入区域和阻碍；OCR 可能遗漏控件。根据本次画面提出可核验的导航或定位，不能据历史推测对象、正文或发送结果。若画面确实不可读，不要猜坐标。'}
}
