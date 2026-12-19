// Isolated synthetic speech endpoints for the opt-in standby test. The real
// Android worker only ever receives the monitor's fixed diagnostic command.
import {EventEmitter} from 'node:events'
import {randomUUID} from 'node:crypto'
import {companionCore} from '../../core/mobile.mjs'
import {screens} from '../../tools/mobile/screen.mjs'

function endpoint(){
  return Object.assign(new EventEmitter(),{readyState:1,send(){},close(){},terminate(){this.readyState=3}})
}
export function diagnosticCall(relay){
  const screen=screens()
  let command,expected,detached=false
  const memory={voiceTurn:()=>'',saveVoice(){},answerRecall:(_,ctx)=>expected && ctx.includes(expected)?'verified':'missing'}
  const core=companionCore(memory,screen)
  const worker=endpoint()
  worker.send=text=>{
    if(text.startsWith('screen:'))command=JSON.parse(text.slice(7))
  }
  core.bind(worker)
  function talk(transcript){
    const phone=endpoint(),cloud=endpoint(),spoken=[]
    relay(phone,cloud,memory,async text=>{spoken.push(text);return Buffer.from([1,2])},
      ()=>'reply',screen,core)
    const emit=(type,data)=>cloud.emit('message',JSON.stringify({type,...data}))
    emit('session.updated',{provider:'doubao'})
    phone.emit('message','screen:v6',false)
    phone.emit('message','self-check:v1',false)
    const item_id=randomUUID()
    emit('input_audio_buffer.speech_started',{item_id})
    emit('conversation.item.input_audio_transcription.completed',{item_id,transcript})
    return {spoken,hangup:()=>phone.emit('close',1000)}
  }
  const first=talk('开始手机自检。')
  if(!command?.selfCheck){first.hangup();core.close();throw Error('diagnostic dispatch')}
  return {
    id:command.id,
    hangup(){first.hangup();detached=true},
    async verify(message){
      if(!detached)return false
      expected=message
      worker.emit('message',JSON.stringify({id:command.id,message}),false)
      const next=talk('刚才手机自检结果是什么')
      await new Promise(resolve=>setImmediate(resolve))
      next.hangup()
      return next.spoken.includes('verified')
    },
    close:core.close
  }
}
