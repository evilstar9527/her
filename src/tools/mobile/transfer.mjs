import {config} from '../../infrastructure/config.mjs'
import {mobileModel} from './model.mjs'

const decide=mobileModel({settings:{...config.companion.mobile,fallback:null}})
// OCR is scoped to a single delivery. Remember evidence classes only, never
// a message, person, coordinates or a screenshot from an earlier display.
export function transferFrame(rows,recipientKey){
  const roles=new Set(['recipient','wrapped','body','选择一个聊天','选择联系人','发送','发送给','留在微信','分享成功','通讯录','发现','发送失败'])
  return rows.filter(r=>r.confidence>=0.5).map(r=>r.label===recipientKey?'recipient':r.label)
    .filter(s=>roles.has(s)).sort()
}
const prompt=`wrapped 是本机对齐两行后逐字匹配的完整收件人名称，只能 pick 打开预览，不能作为发送凭据。title 仅表示局部重读后精确匹配的聊天标题，shortcut 是最近转发横排入口，与下方同一会话重复时只选列表项。判断微信当前窗口。controls 是脱敏的 OCR 证据，recipient 和 body 分别表示本地已核对的收件人和正文。candidate 是本次允许的操作。结合页面语义判断是否适用，只输出 JSON {"op":"动作名"}。布局、控件顺序和是否有取消按钮不固定。pick 选择唯一收件人，scroll 浏览选择器，send 仅在分享确认页的收件人、正文、发送按钮均明确时可用，openChat 仅打开会话，不发送也不验收。列表里 recipient 唯一且出现通讯录、发现等底部导航时，可以打开对应会话，body 可能只是列表摘要，需要进入后再核实，chat 表示核实已在目标会话（不能把列表摘要、草稿或分享窗口当聊天消息。change 是相邻画面的证据变化，仅当前 controls 可证明结果。history 是同一任务刚才的页面判定和操作提议，previous 记录刚才的动作。切换显示屏后要重新核对当前标题和正文，不用重复打开聊天页。若当前已在聊天页面，包括主屏直接打开或从列表打开会话，页面仅显示匹配的标题 recipient 和消息 body，且无列表导航和分享控件，即可返回 chat）。未加载好选 wait，无法核对选 stop。禁止猜坐标或增加操作。`

// Coordinates identify the chosen control. They never establish authorization.
export function transferPoint(rows,stage,recipientKey='文件传输助手',lookupOnly=false){
  const unique=name=>{
    const hits=rows.filter(r=>r.label===name)
    return hits.length===1 && hits[0].confidence>=0.5?hits[0]:null
  }
  const has=name=>rows.some(r=>r.label===name)
  const point=(op,{x,y})=>({op,x,y})
  const send=unique('发送'),wait={op:'wait'}
  let recipient=unique(recipientKey)
  if(stage===4)return ['留在微信','分享成功','已分享','已发送'].some(unique)?{op:'ok'}:wait
  const picker=['选择','选择一个聊天','选择联系人','选择聊天','最近聊天'].some(unique)
  if(stage===5 || stage===6){
    // Header-only recognition has no tap coordinates and cannot open a row.
    if(!has(recipientKey) && !['通讯录','发现','我'].some(has))recipient=unique('title')
    if(!recipient || picker || ['发送','发送给','取消','发送失败'].some(has))return wait
    if(['通讯录','发现','我'].some(has))return stage===5?point('openChat',recipient):wait
    return lookupOnly || rows.some(r=>r.label==='body' && r.confidence>=0.5)?{op:'chat'}:wait
  }
  if(stage===0 && picker && !has('发送') && !has('发送给')){
    const matches=rows.filter(r=>r.label===recipientKey)
    const strip=matches.filter(r=>r.shortcut===true)
    if(strip.length){
      const list=matches.filter(r=>!r.shortcut)
      if(strip.length!==1 || list.length!==1 || list[0].y<=strip[0].y || list[0].confidence<0.5)return wait
      recipient=list[0]
    }
    if(recipient)return point('pick',recipient)
    if(!has(recipientKey)&&has('wrapped')){
      const wrapped=unique('wrapped')
      return wrapped?point('pick',wrapped):wait
    }
    if(!has(recipientKey))return {op:'scroll',x:500,y:750}
  }
  if(stage===3 && !lookupOnly && recipient && send && unique('body') && unique('发送给'))
    return point('send',send)
  return wait
}

export async function decideTransfer(rows,stage,recipientKey,lookupOnly,ask=decide,history=[]){
  if(!lookupOnly && [5,6].includes(stage) &&
    rows.some(r=>['选择一个聊天','选择联系人','留在微信','分享成功','返回应用'].includes(r.label) && r.confidence>=0.5))
    return {op:'reopen'}
  const candidate=transferPoint(rows,stage,recipientKey,lookupOnly)
  if(['wait','ok'].includes(candidate.op))return candidate
  const controls=rows.map(({label,x,y,confidence,shortcut})=>({shortcut,label:label===recipientKey?'recipient':label,x,y,confidence}))
  const previous=stage===6?'已点击会话列表中唯一的目标联系人，正在验证打开后的新页面。':undefined
  const frame=transferFrame(rows,recipientKey)
  const prior=history.at(-1)?.frame
  const change=prior?{appeared:frame.filter(x=>!prior.includes(x)),gone:prior.filter(x=>!frame.includes(x))}:undefined
  const result=await ask(prompt,{controls,candidate:candidate.op,lookupOnly,previous,history,change})
  if(result?.op===candidate.op)return candidate
  // A negative interpretation of a read-only receipt is not a failed
  // send. Ask for a fresh frame, never open or send from this branch.
  if(candidate.op==='chat' && !lookupOnly && result?.op==='stop')return {op:'wait'}
  return {op:result?.op==='stop'?'stop':'wait'}
}
