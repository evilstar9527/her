import {backgroundChannel} from './background.mjs'
import {cameraChannel} from '../../tools/vision/camera.mjs'
import {taskHub} from '../../tasks/hub.mjs'
import {voiceMind} from '../../mind/dialogue.mjs'
import {mobileDialogue} from '../../tools/mobile/dialogue.mjs'
import {companionCore} from '../../core/mobile.mjs'
import {bargeDetector} from './barge.mjs'
import {mobileOpration,screens} from '../../tools/mobile/index.mjs'
import {directWechatEnabled,wechatDraft} from '../../tools/mobile/messages.mjs'
import {conversationIntent} from '../../mind/intent.mjs'
import {speechFrames} from '../../tasks/jobs.mjs'
import {privateOnly} from '../../mind/privacy.mjs'
import {randomUUID} from 'node:crypto'
import {redact,containsSecret,MASK,isoLocal} from '../../infrastructure/util.mjs'
import {playback} from './playback.mjs'
import {turnContext} from './turn-context.mjs'
import {compatibility,legacyRouter} from './compatibility.mjs'
import {deviceActions} from './device-turn.mjs'
import {delegation} from './delegation.mjs'
import {conversationRuntime} from './conversation-runtime.mjs'
import {bindPhone} from './phone-events.mjs'
import {bindCloud} from './cloud-events.mjs'
const compactSpeech = text => text.toLowerCase().replace(/[\p{P}\s]/gu,'')
export {wantsHandoff} from './device-turn.mjs'
// Wait for playback acknowledgement before treating an answer as shared history.
export function relay(phone, cloud, memory, render=speechFrames, decide=conversationIntent, screen=screens(), shared) {
  const call={
    baseline:undefined,dirty:false,watch:undefined,meter:false,duplex:false,established:false,
    ready:false,last:Date.now(),turn:undefined,active:undefined,seq:0,inboxClient:false,
    inboxId:undefined,selfCheckClient:false,lastScreen:undefined,planning:undefined,
    interruptedInput:undefined,foodUntil:0,foodClient:false,actionClient:false,
    screenClient:false,quiet:false,muted:false,recentSpeech:'',echoUntil:0,listening:false,
    previous:'',lastReply:'',headset:false,epoch:memory.memoryEpoch?.(),timer:undefined,
    closed:false,silenceVersion:0,abandoned:0,receivedAudio:false
  }
  const core=shared || companionCore(memory,screen)

  const record=memory.metric || (()=>{})
  const stale=()=>call.dirty || (call.baseline!=null && call.baseline!==memory.voiceRevision?.())
  const first=t=>{
    if (t.first) return
    t.first=true
    clearTimeout(call.watch)
    if (!t.finalAt && !t.requestAt) return
    if (call.meter) phone.send('start:'+t.seq)
    if(t.requestAt)return
    record('first',Date.now()-t.finalAt)
    if (t.local && t.dialogue) record('grounded',Date.now()-t.finalAt)
  }
  function watchdog(t,ms) {
    clearTimeout(call.watch)
    call.watch=setTimeout(()=>{
      if (!call.closed && call.turn===t && !t.first) {
        record('timeout')
        interrupt()
        call.turn=null
        phone.send('clear')
        schedule()
      }
    },ms)
    call.watch.unref()
  }

  const send = (type, data = {}) => cloud.send(JSON.stringify({ type, event_id: randomUUID(), ...data }))
  const fail = () => { if (!call.closed) { record('error'); phone.close(1011, 'model') } }
  const think=memory.voiceMind ?? (!memory.mobileDecision && decide===conversationIntent && process.env.HER_OFFLINE!=='1'?voiceMind():null)
  const agent=(think || memory.mobileDecision) && mobileDialogue(memory.mobileDecision,{think,enabled:directWechatEnabled,directory:screen?.index})
  const legacy=agent?null:wechatDraft()
  const wechat={clear(){agent?.clear();legacy?.clear()}}
  // A new utterance owns the speaker, not the previous app request. Wait for
  // its intent before releasing a slow plan, so a cancellation wins the race.
  function releasePlan(){
    const p=call.planning
    if(!p?.plan || call.closed || call.muted || phone.connected===false || call.turn && !call.turn.chatting)return
    call.planning=null
    if(p.until<=Date.now() || p.epoch!==memory.memoryEpoch?.())return
    try{
      operations.start(p.plan)
    }catch{record('error')}
  }
  const {plans,jobs}=core
  const operations=mobileOpration(core,screen,{
    version:()=>call.screenClient,
    fallback(text){if(call.closed)return false;phone.send(text);return true}
  })
  const hub=taskHub({core,memory,mobile:operations,record,version:()=>call.screenClient})
  const {dispatch}=operations
  const priorScreen=()=>{
    const r=call.lastScreen===null?null:core.recent()
    return r && Date.now()-r.at<90000?r:undefined
  }

  const unheard=core.speech
  call.previous=unheard.at(-1)?.user||''

  function syncEpoch(){
    const next=memory.memoryEpoch?.()
    if(next===call.epoch)return
    agent?.clear()
    call.epoch=next
    call.recentQuestions=undefined
    unheard.length=0
    call.previous=call.lastReply=''
    call.interruptedInput=undefined
    call.dirty=true
  }
  function keepSpeech(t){
    syncEpoch()
    if(!t?.user || t.privateAction || t.played || t.epoch!==call.epoch || (!agent && !privateOnly(t.user)) ||
       containsSecret(t.user) || t.user.includes(MASK) || unheard.some(row=>row.key===t.key))return
    call.previous=t.user.slice(-400)
    unheard.push({key:t.key,user:call.previous,at:t.at})
    if(unheard.length>6)unheard.shift()
    core.remember(unheard)
  }
  const infer=legacyRouter({syncEpoch,agent,priorScreen,call,decide,jobs,memory,plans,core})
  const barge=bargeDetector()
  const scope='call:'+randomUUID()
  const notices=[]
  const camera=cameraChannel(phone,record,undefined,()=>memory.memoryEpoch?.())

  const dispatching=backgroundChannel({
    watch:core.watch,record,version:()=>call.silenceVersion,
    current:t=>call.turn===t&&!call.closed,
    canNotify:t=>!call.closed&&!call.muted&&!call.quiet&&!call.listening&&t.epoch===memory.memoryEpoch?.(),
    notify:notice=>{notices.push(notice);schedule()}
  })
  const dispatchInBackground=dispatching.dispatch
  const detach=core.attach(notice=>{
    if(notice.screen)call.lastScreen=undefined
    if(notice.screen && (call.quiet || call.muted))return
    notices.push(notice)
    schedule()
  })
  const actions=memory.voiceSubmit ? {...memory,voiceWork:jobs.draft} : memory
  function schedule() {
    if (phone.connected===false || !call.ready || cloud.refreshing || call.closed || call.quiet || call.muted || call.timer || call.turn || !notices.length) return
    call.timer=setTimeout(async()=>{
      call.timer=null
      if (phone.connected===false || !call.ready || call.turn || cloud.refreshing || call.closed || call.quiet || call.muted || !notices.length) return
      while(notices.length && 'epoch' in notices[0] && notices[0].epoch!==memory.memoryEpoch?.())notices.shift()
      if(!notices.length)return
      const next=notices[0]
      // A late approval must never attach to an unrelated conversation.
      const staleApproval=next.approvalTurn!=null && (!call.headset || next.approvalTurn!==call.seq)
      const t=call.turn={seq:++call.seq,started:true,notice:true,requestAt:next.requestAt}
      try { await literal(t,staleApproval?{literal:'工作草稿需要确认，请在个人飞书核对。'}:next) }
      catch { if (call.turn===t) { phone.send('clear'); notices.shift(); call.turn=null; schedule() } }
    },notices[0].replyTo===call.seq?0:600)
  }
  // 最终转写后并行生成和分诊。确认是普通聊天前不播放、不记忆、不执行操作。
  const contextFor = user => [memory.voiceTurn?.(user) ?? memory.voiceContext(false,user),jobs.context()]
    .join('\n').replace(/ · 已运行 \d+ (秒|分钟)/g,'')
  const style='只根据实际记录回答，不知道就明说。只回应刚刚听到的最新发言。用一两句自然短句，不要照搬上轮回答、反复问候或复述指令。闲聊时不要汇报工作。'
  function preview(t,user) {
    if (call.duplex || call.closed || t!==call.turn || t.started || t.preview || call.actionClient || call.foodClient || call.listening || call.muted || call.quiet || t.parts.size!==1 ||
        !user || !privateOnly(user) || containsSecret(user) || /提醒我|叫我记得|打开|别说|安静|闭嘴|不要说|工作任务|帮我|先停|先听/.test(user) ||
        user.includes(MASK) || user.length>500 || compactSpeech(user).length<4) return
    t.preview={events:[],bytes:0,context:contextFor(user)}
    t.response={modalities:['text','audio'],instructions:[
      '背景资料，仅在当事人明确接续时使用。',t.preview.context,style,
      '以上对话已结束。只回答当前 用户 发言（'+isoLocal(t.at)+'）'+JSON.stringify(redact(user)),
      '当前话题优先，直接围绕这句话回应，无需提起上一件事。没有实时天气、环境或位置数据，如需要这些信息，先问他当地情况。不能声称已执行操作，不能生成确认数字。',
    ].join('\n')}
    requestReply(t)
  }
  // WebSocket 按提交顺序返回 created。取消时若尚未拿到 id，不能让旧 id 绑定下一轮。

  function discard(t) {
    if (!t?.preview) return
    if (t.requested) call.abandoned++
    if (!t.preview.complete && (call.active || t.requested)) send('response.cancel')
    call.active=null
    t.requested=false
    t.preview=null
  }
  const plainRouting=t=>t?.routing && !/微信|飞书|验证码|密码|提醒我|帮我|打开|发送|转发|下单|支付|确认|取消|停止|闭嘴/.test(t.user)
  function interrupt(merging=false) {
    if(call.turn?.dialogue || call.turn?.listening || (!merging && call.turn?.holding && !call.turn?.meal))keepSpeech(call.turn)
    // During routing there is a complete transcript but no dialogue flag yet.
    // Only carry plain conversation, never revive an unclassified tool request.
    if(plainRouting(call.turn))
      keepSpeech(call.turn)
    if(think && call.turn?.thinking && call.turn.epoch===memory.memoryEpoch?.() && call.turn.user &&
        !containsSecret(call.turn.user) && !call.turn.user.includes(MASK))call.interruptedInput=call.turn.user.slice(-400)
    call.turn?.prepareAbort?.abort()
    call.turn?.abort?.abort()
    discard(call.turn)
    clearTimeout(call.turn?.timeout)
    if (call.turn?.notice && call.turn.first) notices.shift()
    if (call.turn?.done || call.active) call.echoUntil=Date.now()+2500
    if (call.turn?.requested && !call.duplex) call.abandoned++
    if (call.active || call.turn?.requested) send('response.cancel')
    call.active=null
  }
  function turnError(t){
    if(call.closed || !t || t!==call.turn)return
    record('error')
    interrupt()
    call.turn=null
    phone.send('clear')
    schedule()
  }
  function silence() {
    camera.cancel()
    call.silenceVersion++
    call.planning=null
    wechat.clear();call.inboxId=null
    if (call.duplex && call.turn) call.dirty=true
    if (call.turn?.first) record('interrupt')
    interrupt()
    clearTimeout(call.timer)
    call.timer=null
    call.turn=null
    call.quiet=true
    call.foodUntil=0
    notices.length=0
    jobs.consume('')
    phone.send('clear')
    phone.send('quiet')
  }
  const {literal,output,requestReply,commit,rememberSpeech}=playback({call,compactSpeech,memory,cloud,record,render,send,silence,first,phone,fail,schedule,think,stale,
    notices,agent,unheard,core})
  const {anticipate,preload,utteranceContext,probePages}=turnContext({plans,call,think,camera,dispatching,memory,hub,core,scope,unheard,jobs,record,agent,priorScreen})
  const legacyTurn=compatibility({agent,memory,scope,jobs,infer,call,record,discard,literal,keepSpeech,silence,releasePlan,core,
    shared,contextFor,output,operations,screen,priorScreen,schedule,phone,unheard,actions,send,
    syncEpoch,stale,turnError,style,requestReply})
  const deviceTurn=deviceActions({agent,call,discard,jobs,wechat,plans,dispatch,literal,screen,silence,schedule,
    send,operations,record,priorScreen,legacy,memory,phone,think,legacyTurn})
  const delegateTurn=delegation({think,call,discard,dispatchInBackground,camera,memory,literal,plans,dispatch,record,operations,
    syncEpoch,schedule})
  const respond=conversationRuntime({call,compactSpeech,agent,discard,jobs,schedule,memory,syncEpoch,think,probePages,preload,record,
    priorScreen,hub,scope,core,utteranceContext,dispatchInBackground,literal,delegateTurn,
    silence,releasePlan,unheard,send,deviceTurn})
  const closePhone=bindPhone({phone,camera,call,record,silence,schedule,memory,notices,core,
    jobs,commit,turnError,fail,agent,anticipate,cloud,barge,interrupt,send,wechat})
  bindCloud({cloud,call,wechat,record,interrupt,jobs,phone,schedule,fail,send,memory,watchdog,preload,respond,
    turnError,agent,infer,compactSpeech,think,preview,output,discard,requestReply})
  phone.once('close', code => {
    camera.reset()
    call.closed=true
    closePhone()
    if(call.planning && call.screenClient>=6 && call.turn?.seq===call.planning.seq)
      call.planning.detached=true
    if(call.turn?.dialogue || call.turn?.listening || call.turn?.holding && !call.turn.meal || plainRouting(call.turn))keepSpeech(call.turn)
    call.turn?.prepareAbort?.abort()
    call.turn?.abort?.abort()
    clearTimeout(call.watch);clearTimeout(call.timer);clearTimeout(call.turn?.timeout)
    if(code && code!==1000) record('drop')
    memory.forgetQuestion?.(scope)
    detach()
    if(!shared)core.close()
    call.turn=null
    cloud.terminate()
  })
  return () => Date.now() - call.last > (call.ready ? 90000 : call.established ? 60000 : 12000)
}
