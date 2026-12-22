import {sshPath,sshArgs} from '../tools/work/remote.mjs'
import {execFile} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {HOME} from '../infrastructure/config.mjs'
import {redact} from '../infrastructure/util.mjs'
import {projectRoute} from './projects.mjs'
import {resolveSession} from './sessions.mjs'
import {codexRpc} from './session-adapter/rpc.mjs'

// Keep protocol envelopes out of the conversation without changing message
// IDs, pagination offsets or the raw text used to verify desktop ownership.
export function transcriptText(role,text){
  const tag='send_user_message_question_reply'
  if(role==='user'&&text.startsWith('<'+tag+'>')&&text.endsWith('</'+tag+'>')){
    try{
      const pairs=JSON.parse(text.slice(tag.length+2,-tag.length-3))
      if(Array.isArray(pairs)&&pairs.length&&pairs.every(p=>typeof p?.question==='string'&&typeof p.answer==='string'))
        return redact(pairs.map(p=>'问　'+p.question+'\n\n答　'+p.answer).join('\n\n'))
    }catch{}
  }
  return redact(text)
}

const herdr=join(HOME,'.local/bin/herdr-core')
export const readerSource=['reader','codex-index','page-index','read-session'].map(name=>readFileSync(new URL('./session-adapter/'+name+'.mjs',import.meta.url),'utf8')).join('\n')
function run(bin,args,input='',timeout=12000){
  return new Promise((resolve,reject)=>{
    const p=execFile(bin,args,{timeout,maxBuffer:48<<20},(err,out)=>err?reject(Error('session transport failed')):resolve(out))
    p.stdin.on('error',()=>{})
    p.stdin.end(input)
  })
}
export async function readTranscript({ssh,...target},cursor){
  const code=readerSource+'\nprocess.stdout.write(JSON.stringify(readSession('+JSON.stringify({...target,cursor})+')))'
  const result=ssh?await run('/usr/bin/ssh',[...sshArgs(ssh),sshPath+'node --input-type=module'],code):target.remote?await run(herdr,['exec','-i','--on','192.0.2.10','node --input-type=module'],code):
    await run(process.execPath,['--input-type=module'],code)
  return JSON.parse(result)
}
const signature=(target,sid)=>createHash('sha256').update(JSON.stringify([target.address,target.born,target.pid,sid])).digest('hex')
// Keep the app-server process for a resumed Codex turn until completion.
// Only steer/interrupt a turn started through this connection.
const owned=new Map(), starting=new Set(), jobs=new Set()
export const activeSessions=()=>jobs.size?Promise.allSettled([...jobs]):null
async function codexAction(sid,action,text){
  const live=owned.get(sid)
  if(live){
    if(action==='pause'){
      await live.req('turn/interrupt',{threadId:sid,turnId:live.turnId})
      return '已请求中断当前 Codex 轮次。'
    }
    await live.req('turn/steer',{threadId:sid,expectedTurnId:live.turnId,input:[{type:'text',text}]})
    return 'Codex 已接收补充。'
  }
  if(action==='pause')return '当前轮次由其他客户端控制，未中断。'
  if(starting.has(sid))return '这个会话还在连接中，未重复派发。'
  starting.add(sid)
  const ack=Promise.withResolvers()
  let submitted=false
  const job=codexRpc(async({req,waitFor})=>{
    await req('thread/resume',{threadId:sid,excludeTurns:true})
    const done=waitFor(m=>m.method==='turn/completed'&&m.params?.threadId===sid)
    done.catch(()=>{})
    submitted=true
    const result=await req('turn/start',{threadId:sid,input:[{type:'text',text}]})
    starting.delete(sid)
    owned.set(sid,{req,turnId:result.turn.id})
    ack.resolve('Codex 已接收，正在执行。')
    await done
  },3600000)
  jobs.add(job)
  job.catch(async()=>{
    if(submitted)return ack.resolve('未核实执行回执，未重复发送。')
    ack.resolve('原客户端未开放直控，未排队。')
  }).finally(()=>{starting.delete(sid);jobs.delete(job);owned.delete(sid)})
  return Promise.race([ack.promise,new Promise(resolve=>setTimeout(resolve,12000,'等待 Codex 回执，请稍后查看会话。').unref())])
}

export function sessionStream({work,transfer,resolve=resolveSession,read=readTranscript,command=run}={}){
  const cache=new Map(),pending=new Map()
  async function refresh(id){
    const managed=id.startsWith('work:')
    const target=managed?work?.(id):await resolve(id)
    if(!target)return
    const old=cache.get(id)
    const {sid,events,cursor,reset,missing}=await read(target,old?.cursor)
    const binding=signature(target,sid)
    const rows=reset||old?.binding!==binding?new Map():old.rows
    // Filter before pagination so a tool-heavy turn cannot create blank pages.
    for(const {uid,ts,role,text,clientId} of events){
      if((role==='user'||role==='assistant'||role==='status')&&typeof text==='string'&&text.trim())
        rows.set(uid,{uid,ts,role,text:transcriptText(role,text),...(clientId?{clientId}:{})})
    }
    const value={target,sid,binding,rows,cursor,missing,managed}
    cache.delete(id)
    cache.set(id,value)
    if(cache.size>4)cache.delete(cache.keys().next().value)
    return value
  }
  async function page(id,before){
    if(!/^(work|codex|herdr):/.test(id))return
    try{
      if(!pending.has(id))pending.set(id,refresh(id).finally(()=>pending.delete(id)))
      const entry=await pending.get(id)
      if(!entry)return
      const {target,sid,binding,rows,managed,missing}=entry
      const all=[...rows.values()]
      const end=before>0?Math.min(before,all.length):all.length,start=Math.max(0,end-35)
      const busy=target.kind==='codex'?owned.has(sid):['working','running','busy'].includes(target.state)
      const controls=managed||missing||starting.has(sid)||target.kind==='codex'&&!busy&&target.state==='recent activity'||target.kind==='claude'&&!['working','running','busy','done','idle'].includes(target.state)?[]:busy?['add','redirect','pause']:['add','resume']
      return {binding,turn:target.turn,controls,busy,missing,events:all.slice(start,end),before:start,total:all.length}
    }catch{return {unavailable:true,events:[],controls:[]}}
  }
  async function apply(data,action,text){
    const id=data.task.id
    const prior=cache.get(id)
    if(!prior||prior.managed||prior.binding!==data.stream?.binding)return '会话已变化，未执行。'
    const current=await refresh(id)
    if(!current||current.binding!==prior.binding)return '会话已更换，请刷新。'
    const {target,sid}=current
    if(current.missing||[...current.rows.values()].at(-1)?.uid!==data.stream.events.at(-1)?.uid)return '会话进展已变化，请刷新后继续。'
    const route=action==='resume'&&projectRoute(data.task.workSpace)
    const provider=target.kind==='codex'?'codex':target.remote?'ubuntu':'claude'
    if(route && route!==provider){
      if(!transfer || current.missing)return '原会话不可用，未启动其他执行器。'
      if(owned.has(sid)||starting.has(sid)||target.kind==='claude'&&
        (target.turn!==data.stream.turn||!['done','idle'].includes(target.state))||
        target.kind==='codex'&&!['done','interrupted'].includes(data.task.state))
        return '尚未确认原会话已停下，未重复执行。'
      const messages=[...current.rows.values()].filter(e=>e.text&&['user','assistant'].includes(e.role))
      if(!messages.slice(-6).some(e=>e.role==='user'))return '没有找到原始委派，未切换执行器。'
      const priorTurn=messages.at(-1)
      if(priorTurn.uid!==data.stream.events.findLast(e=>['user','assistant'].includes(e.role))?.uid)
        return '会话已有新进展，请刷新后继续。'
      const context=messages.slice(-6).map(e=>[e.role,e.text.slice(0,900)])
      return transfer({binding:current.binding,workSpace:data.task.workSpace,text,context,title:data.task.title})
    }
    if(target.kind==='codex'){
      if(!owned.has(sid)&&target.state==='recent activity')return '原会话正在活动，未另起执行。'
      if(!!data.stream.busy!==owned.has(sid))return '当前轮次已变化，未修改。'
      return codexAction(sid,action,text)
    }
    return controlClaude({target,turn:data.stream.turn,action,text,binding:prior.binding,
      refresh:()=>refresh(id),command,herdr})
  }
  return {page,apply}
}

// Shared with the ephemeral SSH worker. Never send after an unverified interrupt.
export async function controlClaude({target,turn,action,text,binding,refresh,command,herdr,send,structured=false}){
  const failed=(receipt,delivery='rejected')=>structured?{receipt,delivery}:receipt
  if(target.turn!==turn||!['working','running','busy','done','idle'].includes(target.state))return failed('已进入另一轮，未执行。')
  if(text.trimStart().startsWith('/'))return failed('直发仅支持普通消息，请在原窗口使用终端命令。')
  if(action==='pause'||action==='redirect'){
    if(!['working','running','busy'].includes(target.state))return failed('该轮次已经结束。')
    const receipt=JSON.parse(await command(herdr,['interrupt',target.address,'--json']))
    if(receipt.outcome!=='stopped')return failed('未核实中断，没有发送新要求。')
    if(action==='pause')return '已向 Claude 请求中断。'
    await command(herdr,['wait',target.address])
    const checked=await refresh()
    // Herdr advances the turn counter when a running turn stops.
    if(checked?.binding!==binding||checked.target.turn!==target.turn+1||
       !['idle','done'].includes(checked.target.state))return failed('窗口已变化，未发送新要求。')
  }
  if(send)return send()
  const sent=JSON.parse(await command(herdr,['send','--json',target.address,'--',text]))
  if(!sent.started)return failed('未收到启动回执，请核对会话。','unknown')
  return '已投递至 Claude 窗口，等待会话回显。'
}
