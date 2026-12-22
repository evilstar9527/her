import {meal} from '../../mind/phone-intent.mjs'
import { taskRequest } from '../../mind/task-intent.mjs'
import { randomUUID } from 'node:crypto'
import { MASK, containsSecret } from '../../infrastructure/util.mjs'
import { prepare, privateOnly } from '../../mind/privacy.mjs'

export async function phoneInput(text,memory) {
  const user=text.trim()
  if (!user || user.length>1200 || containsSecret(user) || user.includes(MASK)) return {reply:'请发简短、不含密钥的内容。'}
  const key=randomUUID()
  if(memory.chatOnly){
    if(user.startsWith('/'))return {reply:'任务服务暂不可用，未执行。'}
    return {reply:await memory.chat(key,user,false,null,'手机')}
  }
  const food=!memory.hasExecution?.() && meal(user)
  if (food) return {food}
  const group=!memory.hasExecution?.() && await memory.resolveGroup?.(user,'phone')
  if (group?.literal) return {reply:group.literal}
  if (group?.group) {
    const draft=await memory.voiceSubmit?.(key,group.task,group.group)
    return {reply:draft?.started?'正在查群消息，详情发到工作飞书。':'群查询没有启动。'}
  }
  if(memory.hasExecution?.() && !user.startsWith('/'))return {reply:await memory.chat(key,user,false,null,'手机')}
  const request=taskRequest(user)
  if (request && memory.taskControl) {
    const item=memory.taskControl(request,key)
    return {reply:item.literal || (item.approve?.()?'调整已提交。':'任务状态已变，请查工作进度。')}
  }
  if (!privateOnly(user)) {
    const reply=await prepare({key,user},{voiceProgress:memory.voiceProgress,voiceWork:async(id,task)=>{
      const item=await memory.voiceSubmit?.(id,task)
      if (item?.started) return '已经开始处理，详情发到工作飞书。'
      return item ? '工作 #'+item.id+' 待确认。请核对工作飞书里的任务，在个人飞书发「确认工作 #'+item.id+'」。' : '没有创建工作任务。'
    }})
    return {reply}
  }
  if (/^(?:\/|忘记|停止|暂停|删除|清空)/.test(user)) return {reply:'请在个人飞书里发送管理指令。'}
  return {reply:await memory.chat(key,user,false,null,'手机')}
}

export async function serveInput(req,res,memory) {
  const send=(code,data)=>res.writeHead(code,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'}).end(JSON.stringify(data))
  if (req.headers.origin || req.headers['x-companion-client']!=='android' ||
      req.headers['content-type']?.split(';')[0]!=='application/json') return send(403,{})
  try {
    const parts=[]
    let n=0
    for await (const part of req) {
      n+=part.length
      if (n>6400) return send(413,{})
      parts.push(part)
    }
    const {text}=JSON.parse(Buffer.concat(parts))
    if (typeof text!=='string') return send(400,{})
    const started=performance.now()
    const result=await phoneInput(text,memory)
    send(200,result)
    try{memory.metric?.('phoneReply',performance.now()-started)}catch{}
  } catch { send(500,{}) }
}
