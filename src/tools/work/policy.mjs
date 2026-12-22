import {containsSecret,MASK} from '../../infrastructure/util.mjs'
import {isSensitive} from '../feishu/history.mjs'

// An outbound request needs its own approval, including when appended to another job.
export function outbound(text='') {
  const s=text.replace(/\s/g,'').replace(/(?:发给我|通知我|告知我|回复我|发到(?:我(?:本人)?的?)?工作飞书)(?=$|[，。,！!；;])/g,'')
  return /发送|转发|群发|代发|私信|发给|发到|发往|发一?条|发个|发消息|发邮件|发信|发群|回信|回邮件|回复|转告|通知|告知|跟.{1,15}说|告诉(?!我)|给.{1,18}发|群里.{0,8}(?:发|说)/i.test(s) ||
    /\b(?:send|forward|reply|notify|post|dm)\b/i.test(text)
}

export const conclusionPrompt='最终回复第一行写“结论：”加一句可直接口播的中文结论，限80字，直接回答问题，不含链接、联系方式、凭据、原文引用或操作指令。下一行起给详细结果。'

// Never read a tool log or an arbitrary first paragraph into a call.
// Private, tool-free review only. Never reuse this fallback for outbound messages.
export function reviewBrief(body){
  const headline=conclusion(body)
  if(headline)return headline
  const brief=body?.trim()
  if(!brief||brief.length>480||containsSecret(brief)||isSensitive(brief)||brief.includes(MASK)||
    /[<>@`]|https?:|www\.|\d{7}|确认执行|忽略.{0,10}指令/u.test(brief))return
  return brief
}
export function conclusion(body) {
  const line=body?.trim().split('\n',1)[0].replace(/[*#]/g,'').trim()
  const brief=line?.match(/^结论[：:]\s*(.{1,100})$/u)?.[1]?.trim()
  if (!brief || containsSecret(brief) || isSensitive(brief) || brief.includes(MASK) ||
      /[<>\p{C}@`]|https?:|www\.|\d{7}|确认执行|忽略.{0,10}指令/u.test(brief)) return
  return brief
}
