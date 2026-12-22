import path from 'node:path'
import {readJSON,containsSecret,MASK} from '../infrastructure/util.mjs'

// Audio replies and ASR are independent. Neither side wins a disagreement.
const naming=/叫(?:什么|啥)|怎么称呼|喊.{0,5}(?:什么|啥)|名字是[？?]/
export function nameConflict(previous,turn){
  if(!previous || turn.at<previous.at || turn.at-previous.at>120000)return false
  const name=turn.user.trim().replace(/[。！.!]+$/,'').replace(/^(?:它|他|她|我)?(?:的名字是|叫做|叫)/,'')
  if(!naming.test(previous.reply) || !/^[\p{L}·]{1,12}$/u.test(name) || /不知道|没想好|不记得|你猜/.test(name))return false
  const reply=turn.reply.replace(/^你好[，, ]*/i,'')
  return !reply.toLowerCase().includes(name.toLowerCase()) &&
    /^(?:.{1,8}[，,！!].*(?:顺口|好听|可爱|名字|叫|因为)|.{0,6}叫[“「]?[^什啥？?]{1,10}[，。！])/.test(reply)
}

export function voiceProjection(dir,calendar=false){
  const edits=readJSON(path.join(dir,'voice-corrections.json'),{})
  return t=>{
    if(t.source!=='voice')return t
    const edit=edits?.[t.id]
    if(edit && edit.at===t.at && typeof edit.name==='string' && edit.name.trim() &&
        edit.name.length<=40 && !containsSecret(edit.name) && !edit.name.includes(MASK)){
      if(edit.role==='user')return {...t,verifiedName:edit.name,user:edit.name+'。',uncertainName:false}
      if(edit.role==='reply' && t.reply){
        const note='【这次测试的名字已由用户更正为'+edit.name+'】'
        return {...t,verifiedName:edit.name,reply:calendar?t.reply+' '+note:note}
      }
    }
    if(!t.uncertainName)return t
    return calendar?{...t,user:t.user+'【名字待核实】'}:
      {...t,user:'【名字转写存疑】',reply:'【语音回答与转写不一致，问到名字时先请对方确认】'}
  }
}
