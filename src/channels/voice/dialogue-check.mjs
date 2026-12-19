import fs from 'node:fs'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {EventEmitter} from 'node:events'
import {setTimeout as sleep} from 'node:timers/promises'
import {mobileDialogue} from '../../tools/mobile/dialogue.mjs'
import {directWechatEnabled} from '../../tools/mobile/messages.mjs'

// Inject finalized transcripts, not a phone action. Only one exact self-test
// command can cross the bridge; all normal audio, work and memory are isolated.
export async function runDialogueCheck(dir,core,relay,idle,mobile,think){
  const file=join(dir,'dialogue-check.json')
  if(!idle() || !fs.existsSync(file) || !directWechatEnabled())return
  const {at,show,viewLast}=JSON.parse(fs.readFileSync(file))
  if(!Number.isSafeInteger(at)||at>Date.now()||Date.now()-at>30000)return
  if(viewLast===true){
    fs.renameSync(file,file+'.viewed')
    const prior=JSON.parse(fs.readFileSync(file+'.used'))
    if(!prior.show || !Number.isSafeInteger(prior.at) || prior.at>at || at-prior.at>7200000)return
    const stamp=new Date(prior.at).toLocaleTimeString('en-GB',{timeZone:'Asia/Shanghai'})
    if(!mobile.viewTransfer('Companion 后台测试 '+stamp,true))throw Error('not connected')
    return
  }
  fs.renameSync(file,file+'.used')
  const to='文件传输助手',body='助手消息测试'
  if(show===true){
    // Use the phone's built-in, timestamped File Transfer Assistant share probe.
    const body='Companion 后台测试 '+new Date(at).toLocaleTimeString('en-GB',{timeZone:'Asia/Shanghai'})
    const utterance='给微信文件传输助手发一条消息，正文是「'+body+'」，发完之后切到主屏幕让我看一下。'
    const result=await mobileDialogue(null,{think,enabled:directWechatEnabled}).resolve(utterance)
    if(result?.send?.to!==to || result.send.body!==body || !result.show ||
       !idle() || Date.now()-at>15000 || !mobile.wechat(result,{diagnostic:true,testBody:body}))throw Error('blocked')
    return
  }
  let command,played
  const phone=Object.assign(new EventEmitter(),{close(){},send(x){
    if(typeof x!=='string')return
    if(x.startsWith('end:'))played=x.replace('end:','played:')
    if(x.startsWith('screen:'))command=JSON.parse(x.slice(7))
  }})
  const cloud=Object.assign(new EventEmitter(),{send(){},terminate(){}})
  relay(phone,cloud,{voiceMind:think},async()=>Buffer.alloc(4),async()=>'send')
  const emit=(type,data)=>cloud.emit('message',JSON.stringify({type,...data}))
  try{
    emit('session.updated',{provider:'doubao'})
    for(const m of ['screen:v6','inbox:v1'])phone.emit('message',m,false)
    for(const transcript of ['给我用微信给文件传输助手捎句话','就说助手消息测试']){
      const item_id=randomUUID()
      emit('input_audio_buffer.speech_started',{item_id})
      emit('conversation.item.input_audio_transcription.completed',{item_id,transcript})
      for(let i=0;i<150 && !played && !command;i++)await sleep(50)
      if(command)break
      if(!played)throw Error('missing prompt')
      phone.emit('message',played,false)
      played=null
    }
  }finally{phone.emit('close',1000)}
  if(command?.app!=='微信'||command.wechat?.to!==to||command.wechat?.body!==body||!idle())throw Error('unexpected command')
  const id=randomUUID(),wechat={to,body}
  core.track(id,{app:'微信',goal:'文件传输助手测试',wechatTarget:wechat,check:true,diagnostic:true})
  core.send('screen:'+JSON.stringify({id,app:'微信',wechat}))
}

// One local marker, one fixed calculator page, never a caller-selected app.
// A positive device receipt for opening the secondary page is mandatory.
export async function runHandoffCheck(dir,mobile,idle,think,record){
  const file=join(dir,'handoff-check.json')
  if(!idle() || !fs.existsSync(file))return
  const {at}=JSON.parse(fs.readFileSync(file))
  if(!Number.isSafeInteger(at)||at>Date.now()||Date.now()-at>20000)return
  fs.renameSync(file,file+'.used')
  const app='计算器'
  const {handoff:target}=await mobileDialogue(null,{think}).resolve('切换到主屏幕，让我自己看。',{previous:{app}})
  if(target?.app!==app || !idle())return record('handoffCheckBlocked')
  const afterVerified=()=>{
    if(Date.now()-at>20000 || !idle())return false
    const question=mobile.handoff(target.app,{app},undefined,true,true)
    record(question?'handoffCheckBlocked':'handoffCheckDispatched')
    return !question
  }
  mobile.dispatch({id:randomUUID(),app,openOnly:true},{app,goal:'独立屏接管测试',diagnostic:true,afterVerified})
}
