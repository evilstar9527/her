import {appendHistory,historyStream} from '../infrastructure/storage/state.mjs'
import {voiceProjection} from './voice-evidence.mjs'
import fs from 'node:fs'
import path from 'node:path'
import {createInterface} from 'node:readline'
import {clip,redact,containsSecret,MASK,localDate} from '../infrastructure/util.mjs'
import {privateOnly} from '../mind/privacy.mjs'

// Unanswered utterances are visible in the calendar, never replayed as dialogue.
export function archive(dir){
  const heard=path.join(dir,'voice-lines.jsonl')
  const complete=path.join(dir,'conversation.jsonl')
  function recordVoice(id,user,at){
    if(!user?.trim() || !privateOnly(user) || containsSecret(user) || user.includes(MASK))return
    appendHistory(heard,JSON.stringify({id,user:clip(redact(user),2000),at,source:'voice'})+'\n',{mode:0o600})
  }
  async function history(day){
    const project=voiceProjection(dir,true)
    const days=new Set(),rows=new Map()
    for(const file of [heard,complete]){
      const stream=historyStream(file)
      try{
        for await(const line of createInterface({input:stream,crlfDelay:Infinity})){
          if(!line)continue
          const t=project(JSON.parse(line))
          if(!Number.isFinite(t.at) || (t.user && !privateOnly(t.user)))continue
          for(const role of ['user','reply']){
            const content=t[role]
            if(!content || containsSecret(content) || content.includes(MASK))continue
            const at=role==='reply'?(t.replyAt??t.at):t.at
            const date=localDate(at)
            days.add(date)
            if(date!==day)continue
            const key=t.id+'-'+role
            rows.set(key,{at,role,text:redact(content),voice:t.source==='voice',
              shared:!!(t.user&&t.reply&&!t.replyAt)})
          }
        }
      }finally{stream.destroy()}
    }
    return {day,days:[...days].sort(),messages:[...rows.values()].sort((a,b)=>a.at-b.at)}
  }
  return {recordVoice,history}
}
