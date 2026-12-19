import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {BRAIN} from '../../infrastructure/config.mjs'
import {containsSecret,MASK} from '../../infrastructure/util.mjs'

const unsafe=/验证码|口令|密码|私钥|密钥|确认执行|确认发送|https?:|[<>@\p{C}]|\d{6}/iu
const direct=/^(?:请|麻烦)?(?:帮我)?(?:用|在|通过)?微信(?:上|里)?(?:给|发给|回复|回)([^，,。：:！!？?]{1,20}?)(?:发(?:送)?(?:一条|个)?(?:消息|信息|微信)?(?:说)?|说|[，,：:])+\s*(.+)$/u
const addressed=/^(?:请|麻烦)?(?:帮我)?给([^，,。：:！!？?]{1,20}?)发(?:送)?(?:一条|个)?微信(?:消息)?(?:说|[，,：:])*\s*(.+)$/u

export function notificationFilter(text){
  const s=text.replace(/^(?:Companion|助手)[，, ]*/i,'').replace(/[。？！?! ]+$/,'').replace(/我(?:的)?(?=微信|美团|小红书|B站|手机)/,'')
  if(/不要|不用|别|假如|如果|怎么|转发|回复|发送|发给|提醒我|“|”/.test(s))return null
  if(/^(?:请|麻烦)?(?:帮我)?(?:看看|看下|看一下|查一下|查查|读一下|读读|念一下|念念|播报|查看|读)?(?:刚才|最近|最新|新)?(?:的)?(?:所有|全部|手机|各个应用|各个软件)?(?:的)?(?:新|未读)?通知(?:有哪些|有什么|都有什么|消息)?$/.test(s))return ''
  const m=s.match(/^(?:请|麻烦)?(?:帮我)?(?:看看|看下|看一下|查一下|查查|读一下|读读|念一下|念念|播报|查看|读)?(?:刚才|最近|最新)?(?:的)?([\p{L}0-9·]{1,18}?)(?:里|上)?(?:有(?:没有)?什么|有没有|有什么|的|有没有新的)?(?:未读|新|最新|最近)?(?:通知|消息)(?:吗|有哪些|有什么)?$/u)
  if(!m || (!s.includes('通知') && !['微信','美团','小红书','B站','哔哩哔哩'].includes(m[1])))return null
  return /^b站$/i.test(m[1])?'哔哩哔哩':m[1]
}

const recipientOnly=/^(?:请|麻烦)?(?:帮我)?(?:(?:用|在|通过)?微信(?:上|里)?(?:给|发给|回复|回)([^，,。：:！!？?]{1,20}?)(?:发(?:送)?(?:一条|个)?(?:消息|信息|微信)?)?|给([^，,。：:！!？?]{1,20}?)发(?:送)?(?:一条|个)?微信(?:消息)?)(?:说)?[，,。！!：: ]*$/u
const cancel=/^(?:取消|算了|别发|不发了|先别发|不要发|停|闭嘴)/
// Match a whole affirmative turn only. Don't strip question marks or
// negatives. "发" is a decision only after the exact preview finished.
const assent=/^(?:好|好的|好啊|好呀|行|行啊|可以|可以的|没问题|对|对的|是的|确定|确认|没错|是|要)$/
const sendNow=/^(?:好[的啊呀]?|行|可以|嗯|对|是的)?(?:请你?|帮我|给我|那就|就这么|就这样|你)?(?:确认|确定|直接|现在|马上|赶紧|快点|快|就)?(?:发|发送)(?:出去|出|给他|给她|给对方|一下|过去)?(?:了)?(?:吧|啊|呀|啦|嘛)?$/
const isConfirmation=s=>assent.test(s)||sendNow.test(s)
const asksToSend=/^(?:直接)?(?:发|发送)(?:出去)?(?:不行吗|可以吗|吗|了吗|了没)?[？?]*$/
const validTo=to=>to && !/^(?:他|她|对方|他们|所有人|大家|群里|谁)$/.test(to) && !/不要|取消|别发|转发|群发|如果|假如|怎么|比如|说|发消息|发微信/.test(to)
const restricted=s=>unsafe.test(s)||containsSecret(s)||s.includes(MASK)
const clarify={literal:'这条微信还没发，请说清收件人和一条普通文字消息。'}

// Read the user's opt-in at the time of dispatch. Removing the preference
// restores the playback/approval flow, including in an existing call.
export function currentWechatEnabled(root=BRAIN){
  try{
    return readFileSync(join(root,'preferences/general.md'),'utf8').split('\n')
      .some(line=>line.startsWith('- ') && line.includes('<!-- pref:427d32 '))
  }catch{return false}
}

export function directWechatEnabled(root=BRAIN){
  try{
    return readFileSync(join(root,'preferences/general.md'),'utf8').split('\n').some(line=>
      line.startsWith('- Companion 在实时语音中按我的明确指令发微信，收件人和正文明确后直接发送，不复述、不二次确认。') && line.includes('<!-- pref:'))
  }catch{return false}
}

// Only final user transcripts can supply a recipient or text. Never fill
// either slot from model output, a notification or a previous call.
const namePattern=/^[\p{L}\p{N}·_. -]{1,20}$/u
const noAction=/别发|不要发|不用发|先不发|不发了|取消|等一下|等会再发|稍后发|先别|先问我|先确认|先复述|如果|假如|比如|能不能|可以吗|群发|转发|提醒我|定时发|草稿|别直接/
const commandPrefix=/^(?:请你?|麻烦你?)?(?:你)?(?:直接)?(?:帮我|替我|给我)?(?:直接)?/
// The recognizer can drop 微 in 发个微信. A channel-less message is
// neither authorization to use Feishu nor evidence that WeChat was intended.
const channelMissing=/^(给[^，,。：:！!？?]{1,20}?发(?:送)?(?:一条|一封|个|条|封)?)(信|消息|信息)(?=说|[，,。：:！!？?]|$)/
const explicitWork=/^(?:工作任务|工作[：:]|(?:请|帮我|请帮我)?(?:在|通过|用)?(?:工作)?飞书)/
const wechatSend=/微信.{0,14}(?:发|回|给|说)|(?:发|回|给).{0,24}微信/
export function privateMessageRequest(text){
  const raw=text.trim().replace(/^(?:Companion|助手)[，, ]*/i,'')
  if(explicitWork.test(raw))return false
  return channelMissing.test(raw.replace(commandPrefix,'')) || wechatSend.test(raw)
}

export function contactLookup(text,previous){
  const s=text.trim().replace(/^(?:Companion|助手)[，, ]*/i,'').replace(commandPrefix,'')
  const request=s.match(/^(?:(?:在|用|去)?微信(?:里|上)?)?(?:搜索|搜|查找)(?:一下|一搜|下)?(?:联系人)?[，, ]*([\p{L}\p{N}·_. -]{1,20}?)[。！!]*$/u)
  if(!request || (!s.includes('微信') && previous?.app!=='微信'))return
  const to=request[1].trim()
  if(!validTo(to)||restricted(to)||/聊天记录|消息|公众号|群聊|附近|然后|发送|外卖|视频|新闻|美团|飞书|小红书|B站/.test(to))return
  return {lookup:true,to}
}

function parseDirect(s){
  const input=s.replace(commandPrefix,'')
  const via=input.match(/^(?:用|在|通过)?微信(?:上|里)?(?:给|发给|回复|回)([^，,。：:！!？?]{1,20}?)(?:发(?:送)?(?:一条|个)?(?:消息|信息|微信)?|说|(?=[，,：:。！!]|$))([\s\S]*)$/u)
  const addressed=input.match(/^给([^，,。：:！!？?]{1,20}?)发(?:送)?(?:一条|个)?微信(?:消息)?([\s\S]*)$/u)
  const nameless=input.match(/^发(?:送)?(?:一条|个)?微信(?:消息)?(?:给([^，,。：:！!？?]{1,20}?)(?=说|[，,：:。！!]|$))?([\s\S]*)$/u)
  const m=via||addressed||nameless
  if(!m)return
  if(/^(?:了没|了吗|了没有|成功了吗|没有|发了吗|发了没|的时候|之前|之后|怎么|能不能|可不可以|行不行|有没有|要不要)/.test(m[2].trim()))return
  const tail=m[2].trim().replace(/^(?:吧|呀|啊|呗|好吗|好不好|行吗|可以吗|吗)[。！!？?]*$/,'')
  if(!m[1] && tail && !/^(?:说|内容是|[，,:：。！!])/.test(tail))return
  return {to:m[1]?.trim(),body:tail.replace(/^[。，,：: ]*(?:就说|说|内容是)?[，,：: ]*/,'').replace(/^[。！!]+$/,'').trim()}
}

function directTurn(raw,last,ask){
  const parsed=parseDirect(raw)
  let to=parsed?.to,body=parsed?.body
  if(!parsed){
    if(!last?.direct || /微信/.test(raw))return null
    if(/^(?:取消|算了|停|闭嘴|别发|不要发|不发了|先别发)/.test(raw))return {literal:'好，没有发送。'}
    if(/^(?:帮我|打开|查一下|看看|换个话题|停止|提醒我|现在几点|微信有什么|工作任务|美团|飞书|你在|你怎么|为什么|不用了|算了|等一下|等等)|点外卖|点一下外卖/.test(raw))return null
    const answer=raw.replace(/[，,\s。！!.]/g,'')
    if(sendNow.test(answer)||asksToSend.test(answer))return ask(last.to,last.body)
    if(!last.to && /^(?:好的?|行|嗯|可以|对|是的|确认|确定)$/.test(answer))return ask(null,last.body)
    if(!last.to){
      to=raw.replace(/^(?:发给|给)/,'').replace(/[。！!]+$/,'').trim()
      body=last.body
    }else{
      to=last.to
      body=raw.replace(/^(?:就说|跟他说|跟她说|告诉他|告诉她|内容是|说)[，,：: ]*/,'')
    }
  }
  if(restricted(raw)||noAction.test(raw)||/^(?:之前|之后|的时候|吗|好不好|怎么发|先别发)/.test(body||'')||
      (to && (!namePattern.test(to)||!validTo(to)||/和|还有|以及|[他她]们|一下$/.test(to)))||
      (body && (body.length>100||!/[\p{L}\p{N}]/u.test(body))))return clarify
  if(!to||!body)return ask(to,body)
  return {stage:'wechatDirect',send:{to,body}}
}

// Scoped to one call. A missing body and an approved preview are distinct.
// Only a completed playback can arm the next turn, never a model guess.
export function wechatDraft(clock=Date.now,enabled=directWechatEnabled){
  let pending,version=0,recent
  function clear(){pending=null;version++}
  function consume(text){
    const last=pending && clock()<pending.until?pending:null
    clear()
    const ticket=version
    const raw=text.trim().replace(/^(?:Companion|助手)[，, ]*/i,'')
    if(last?.channel && /^(?:用|发到)?微信(?:发|吧)?[。！!]*$/.test(raw)){
      if(enabled())return directTurn(last.channel,null,()=>clarify)
      return clarify
    }
    const input=raw.replace(commandPrefix,'')
    if(channelMissing.test(input) && !explicitWork.test(raw) && !restricted(raw) && !noAction.test(raw)){
      const channel=input.replace(channelMissing,'$1微信')
      return {stage:'messageChannel',literal:'用哪个应用发？',played(){
        if(ticket===version)pending={channel,until:clock()+30000}
      }}
    }
    if(enabled()){
      const result=directTurn(raw,last,(to,body)=>({
        stage:to?'wechatBody':'wechatRecipient',
        literal:to?'要发什么？':'发给谁？',
        played(){if(version===ticket)pending={direct:true,to,body,until:clock()+30000}}
      }))
      if(result?.send){
        const key=createHash('sha256').update(result.send.to+'\n'+result.send.body.replace(/[。！! ]+$/,'')).digest('hex')
        if(recent?.key===key && clock()<recent.until)
          return {literal:'这条微信刚才已经交给手机了，没有重复发。'}
        result.dispatched=()=>{recent={key,until:clock()+30000}}
      }
      return result
    }
    if(last?.direct)return clarify
    const s=raw.replace(/^.*[。！？?!，,]\s*我让你(?=(?:帮我)?给[^，。！？]{1,20}发(?:个|一条)?微信[。！!]*$)/,'')
      .replace(/^(?:我想让你|我让你|你能不能|麻烦你|请你)(?=(?:帮我)?(?:给|用微信|微信))/,'')
    const answer=s.replace(/[，,\s]/g,'').replace(/[。！!.]+$/,'')
    if(last && cancel.test(s))return {literal:'好，没有发送。'}
    if(last?.body && isConfirmation(answer))return {send:{to:last.to,body:last.body}}
    function prompt(to,body){
      return {stage:body?'wechatPreview':'wechatBody',literal:body?'微信发给'+to+'，内容是「'+body+'」。要发出去吗？':'给'+to+'的微信，你想说什么？',
        played(){if(version===ticket)pending={to,body,until:clock()+30000}}}
    }
    if(last?.body && asksToSend.test(answer)){
      // Preserve the original expiration. A question never approves a draft.
      pending=last
      return {stage:'wechatQuestion',literal:'还没发。要发就说“发”，不发就说“取消”。'}
    }
    if(!last && /^(?:微信)?直接发(?:不行吗|出去不行吗)[？?]*$/.test(s))
      return {literal:'我还没有待发送的消息。你想发给谁，说什么？'}
    const match=s.match(direct)||s.match(addressed)
    const short=s.match(recipientOnly)
    let to,body
    if(short && (!match || /^(?:消息|信息|微信|一条消息|个消息|说)?[，,。！!：: ]*$/.test(match[2]))){
      to=(short[1]||short[2]).trim()
      if(!validTo(to)||restricted(s))return clarify
      return prompt(to)
    }
    if(match){
      to=match[1].trim()
      body=match[2].trim()
    }else if(last && !last.channel && (!last.body || /^(?:改成|改为|换成)/.test(s))){
      if(/微信|帮我|打开|外卖|飞书|提醒我|不发|换个话题|查一下|算了|别说|暂停|^工作/.test(s))return null
      if(sendNow.test(answer) || asksToSend.test(answer))return prompt(last.to)
      to=last.to
      body=s.replace(/^(?:改成|改为|换成|内容是|就说|跟他说|跟她说|告诉他|告诉她|说)[，,：: ]*/,'')
    }else return null
    if(!validTo(to)||!body||!/[\p{L}\p{N}]/u.test(body)||body.length>100 ||
        /群发|转发|不要发|别发|不发|取消|假如|如果|能不能|可以吗|[？?]$/.test(s) ||
        restricted(s))return clarify
    return prompt(to,body)
  }
  return {consume,clear}
}
