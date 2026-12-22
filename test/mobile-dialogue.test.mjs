import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mobileDialogue} from '../src/tools/mobile/dialogue.mjs'
import {checkStatus} from '../src/tools/mobile/parallel-check.mjs'

function scenario(...results){
  const seen=[]
  let now=0
  const d=mobileDialogue(async(_,input)=>{seen.push(input);return {speech:'request',...results.shift()}},{clock:()=>now})
  return {d,seen,tick:ms=>{now+=ms}}
}
const start={action:'compose',app:'微信',to:'小陈'}
const reply={...start,body:'八点见',continuation:true}
test('同一任务允许回填已核实字段，派发后清除正文，查状态只取手机回执',async()=>{
  const {d,seen}=scenario(start,reply,{action:'status'},{action:'lookup',to:'小明'})
  assert.equal((await d.resolve('帮我用微信给小陈捎句话')).stage,'wechatBody')
  const msg=await d.resolve('就告诉他八点见')
  assert.deepEqual(msg.send,{to:'小陈',body:'八点见'})
  msg.dispatched()
  const previous={app:'微信',summary:'微信已确认分享。'}
  assert.equal((await d.resolve('发了吗',{previous})).literal,previous.summary)
  assert.equal(seen[2].pending,undefined)
  assert.deepEqual((await d.resolve('你搜一下小明',{previous})).lookup,{to:'小明',lookup:true})
  assert.equal(checkStatus(previous.summary),previous.summary)
})
test('发个信先留住正文和联系人，渠道只从本人语音补齐',async()=>{
  const {d}=scenario({...reply,app:'',continuation:false},{action:'compose',app:'微信',continuation:true})
  assert.equal((await d.resolve('给小陈发个信，说八点见')).stage,'messageChannel')
  assert.deepEqual((await d.resolve('微信')).send,{to:'小陈',body:'八点见'})
})
test('拒绝篡改、过期、取消、工作切换、重复发送和模型幻觉',async()=>{
  for(const change of ['expire','clear','work','invent']){
    const {d,tick}=scenario(start,{...reply,to:change==='invent'?'别人':'小陈'})
    await d.resolve('给小陈发个微信')
    if(change==='expire')tick(91000)
    if(change==='clear')d.clear()
    if(change==='work')await d.resolve('工作任务，检查日志')
    assert.ok(!(await d.resolve('就说八点见',{route:'send'}))?.send)
  }
  const {d}=scenario(reply,reply,reply)
  const text='给小陈发微信说八点见'
  const first=await d.resolve(text)
  first.dispatched()
  assert.ok(!(await d.resolve(text))?.send)
  assert.ok(!(await d.resolve('不要发微信给小陈说八点见'))?.send)
})
test('被打断或旧决策迟到都不能发送，模型失败不转工作任务',async()=>{
  let resolve
  const d=mobileDialogue(()=>new Promise(r=>{resolve=r}))
  const req=d.resolve('给小陈发微信说八点见')
  d.clear()
  resolve(reply)
  assert.equal(await req,undefined)
  const fail=mobileDialogue(async()=>{throw Error()})
  assert.equal((await fail.resolve('给小陈发微信说八点见')).stage,'mobileUnresolved')
})

import {relay} from '../src/channels/voice/call.mjs'
import {EventEmitter} from 'node:events'
import {companionCore} from '../src/core/mobile.mjs'
test('两次真实口语转写均接管已完成的应用，无需新建导航或工作任务',async()=>{
  for(const transcript of ['切换到主屏幕吧，我自己看。','切换到主屏幕，让我自己看。']){
    const out=[]
    const link=()=>Object.assign(new EventEmitter(),{send(){},terminate(){},close(){}})
    const phone=link(),cloud=link(),screen={cancel(){},plan:assert.fail}
    const mem={mobileDecision:async(_,data)=>{assert.equal(data.previous.app,'美团');assert.equal(data.utterance,transcript);return {speech:'request',action:'handoff'}},voiceSubmit:assert.fail}
    const core=companionCore(mem,screen)
    core.track('a',{app:'美团',goal:'查看附近外卖'})
    core.event('screen-result:a:已经找到附近的商家。')
    phone.send=x=>out.push(x)
    try{
      relay(phone,cloud,mem,assert.fail,async()=>'reply',screen,core)
      const emit=(type,data)=>cloud.emit('message',JSON.stringify({type,...data}))
      emit('session.updated',{provider:'doubao'})
      phone.emit('message','screen:v6',false)
      phone.emit('message','inbox:v1',false)
      emit('input_audio_buffer.speech_started',{item_id:'t'})
      emit('conversation.item.input_audio_transcription.completed',{item_id:'t',transcript})
      await new Promise(r=>setImmediate(r))
      const commands=out.filter(x=>String(x).startsWith('screen:{')).map(x=>JSON.parse(x.slice(7)))
      assert.equal(commands.length,1)
      assert.equal(commands[0].handoff,true)
      assert.equal(commands[0].app,'美团')
    }finally{phone.emit('close');core.close()}
  }
})
test('由模型判断说话行为，拒绝模糊目标、虚构应用和不完整决策',async()=>{
  const {d}=scenario({action:'handoff'},{action:'handoff',app:'微信'},{action:'handoff',speech:'report'},{action:'handoff',speech:null})
  const ctx={previous:{app:'美团'},active:['美团','小红书']}
  assert.ok((await d.resolve('让我来',ctx)).literal)
  assert.ok((await d.resolve('我来接手',ctx)).literal)
  assert.equal((await d.resolve('他说“切到主屏”',ctx)).choice,'reply')
  assert.equal((await d.resolve('切到主屏',ctx)).stage,'mobileUnresolved')
})
test('同一句原文可以是聊天、独立屏操作或接管，模型是唯一的路由依据',async()=>{
  const text='  工作任务，微信，切到主屏！  '
  const {d,seen}=scenario({action:'reply'},{action:'phone',app:'美团',mode:'browse',routine:'near'},{action:'handoff'})
  assert.equal((await d.resolve(text)).choice,'reply')
  const {plan}=await d.resolve(text)
  assert.equal(plan.goal,text)
  const {prepareScreen}=await import('../src/tools/mobile/screen.mjs')
  assert.deepEqual(prepareScreen(plan,'id',assert.fail).command,{id:'id',app:'美团',adaptive:true,browse:true})
  assert.equal((await d.resolve(text,{previous:{app:'计算器'}})).handoff.app,'计算器')
  assert.deepEqual(seen.map(s=>s.utterance),[text,text,text])
})
test('直接发送偏好只影响发送，不关掉决策入口',async()=>{
  const d=mobileDialogue(async()=>({...reply,speech:'request'}),{enabled:()=>false})
  assert.ok(!(await d.resolve('微信给小陈发八点见')).send)
})
test('只有最终转写进入模型，失败也不能回退到口令、工作任务或微信',async()=>{
  const seen=[],commands=[]
  const phone=Object.assign(new EventEmitter(),{send:x=>commands.push(x),close(){}})
  const cloud=Object.assign(new EventEmitter(),{send(){},terminate(){}})
  const mem={voiceSubmit:assert.fail,recordVoice:assert.fail,mobileDecision:async(_,input)=>{
    seen.push(input.utterance)
    throw Error('offline')
  }}
  relay(phone,cloud,mem,async()=>Buffer.alloc(4),assert.fail,{plan:assert.fail,cancel(){}})
  try{
    const emit=(type,data)=>cloud.emit('message',JSON.stringify({type,item_id:'t',...data}))
    emit('session.updated',{provider:'doubao'})
    for(const flag of ['screen:v6','inbox:v1','self-check:v1'])phone.emit('message',flag,false)
    emit('input_audio_buffer.speech_started')
    emit('conversation.item.input_audio_transcription.delta',{transcript:'打开微信。'})
    const transcript='  开始手机自检。  '
    emit('conversation.item.input_audio_transcription.completed',{transcript})
    emit('conversation.item.input_audio_transcription.completed',{transcript})
    await new Promise(r=>setImmediate(r))
    assert.deepEqual(seen,[transcript])
    assert.ok(!commands.some(x=>String(x).startsWith('screen:')))
  }finally{phone.emit('close')}
})
test('授权范围只来自本轮模型标出的原文片段，自动接管不能凭空开启',async()=>{
  const spec={action:'phone',app:'美团',mode:'operate',cart:'拿一份',checkout:'到结算',show:'交给我'}
  const {d}=scenario(spec,spec)
  assert.deepEqual((await d.resolve('推荐汉堡')).plan.semantic.permission,{})
  assert.deepEqual((await d.resolve('拿一份，到结算交给我')).plan.semantic.permission,
    {cart:true,checkout:true,reviewTransfer:true,showResult:true})
})
test('超时未收到回执的页面不阻塞新操作，仍保留记录用于接收迟到回执',()=>{
  let now=100
  const core=companionCore({}, {cancel(){}},undefined,()=>now)
  try{
    core.track('old',{app:'计算器'})
    assert.equal(core.hasLivePlan,true)
    now+=105001
    assert.equal(core.hasLivePlan,false)
    assert.equal(core.plans.has('old'),true)
    core.track('new',{app:'微信'})
    assert.equal(core.hasLivePlan,true)
  }finally{core.close()}
})

import {mobileOpration} from '../src/tools/mobile/index.mjs'
test('微信发送后接管仅由同一任务的成功回执触发一次，模糊和过期回执不切屏',async()=>{
  for(const mode of ['ok','late','uncertain','background']){
    let now=100
    const screen={cancel(){}},core=companionCore({},screen,undefined,()=>now)
    const sent=[]
    const worker=Object.assign(new EventEmitter(),{readyState:1,terminate(){},send:x=>sent.push(JSON.parse(x.slice(7)))})
    core.bind(worker)
    try{
      const show=mode==='late'?'给我看':undefined
      const {d}=scenario({action:'compose',app:'微信',to:'文件传输助手',body:'测试',show,background:mode==='background'})
      const message=await d.resolve('微信发给文件传输助手，正文是测试，发完给我看')
      assert.ok(mobileOpration(core,screen).wechat(message))
      assert.equal(sent.length,1)
      assert.deepEqual(sent[0].wechat,{to:'文件传输助手',body:'测试'})
      if(mode==='late')now+=31000
      const receipt='screen-result:'+sent[0].id+':'+(mode==='uncertain'?'暂时没法核实结果。':'微信里已出现发出的消息。')
      core.event(receipt)
      core.event(receipt)
      assert.equal(sent.length,mode==='ok'?2:1)
      if(mode==='ok'){
        assert.deepEqual(sent[1].viewChat,{to:'文件传输助手',body:'测试'})
        assert.equal(sent[1].handoff,undefined)
        assert.equal(sent[1].app,'微信')
        assert.equal(sent[1].wechat,undefined)
      }
    }finally{core.close()}
  }
})

import {transferPoint} from '../src/tools/mobile/parallel-check.mjs'
test('接管前区分微信列表、分享结果与实际聊天气泡，查看模式不允许发送',()=>{
  const row=(label,x,y)=>({label,x,y,confidence:1})
  const title=row('recipient',500,90),body=row('body',655,760)
  const list=[row('recipient',300,155),row('通讯录',345,945),row('我',882,945),row('body',480,187)]
  assert.equal(transferPoint(list,5,'recipient').op,'openChat')
  assert.equal(transferPoint(list,6,'recipient').op,'wait')
  for(const stage of [5,6]){
    for(const invalid of [[title],[body],[title,body,row('发送失败',280,990)],[title,body,row('发送',800,790)],
        [title,body,row('发送给',150,300)],[title,title,body]])
      assert.equal(transferPoint(invalid,stage,'recipient').op,'wait')
    assert.equal(transferPoint([title,body],stage,'recipient').op,'chat')
  }
})

test('真机文件传输助手左右两侧的完整正文均可核对，失败或分享页不接管',()=>{
  const title={label:'recipient',x:444,y:54,confidence:1}
  const body={label:'body',x:404,y:815,confidence:0.5}
  assert.equal(transferPoint([title,body],6,'recipient').op,'chat')
  assert.equal(transferPoint([title,{...body,confidence:0.3}],6,'recipient').op,'wait')
  assert.equal(transferPoint([title,body,{...title,label:'发送给'}],6,'recipient').op,'wait')
})

test('仅明确授权的微信发送可使用已聚焦的微信，后台、只读和诊断默认隔离',()=>{
  for(const [opts,msg,allowed] of [
    [{allowCurrent:true},{send:{to:'小明',body:'你好'}},true],
    [{allowCurrent:true},{lookup:{to:'小明',lookup:true}},false],
    [{allowCurrent:true},{send:{to:'小明',body:'你好'},background:true},false],
    [{allowCurrent:true,diagnostic:true},{send:{to:'文件传输助手',body:'测试'}},false],
    [{},{send:{to:'小明',body:'你好'}},false]]){
    const screen={cancel(){}},core=companionCore({},screen)
    let command
    core.bind(Object.assign(new EventEmitter(),{readyState:1,terminate(){},send:x=>command=JSON.parse(x.slice(7))}))
    try{
      assert.ok(mobileOpration(core,screen).wechat(msg,opts))
      assert.equal(!!command.allowCurrentWeChat,allowed)
    }finally{core.close()}
  }
})
test('手机明确未发后才可承接重试；结果不明不重发',async()=>{
  for(const failed of [true,false]){
    const {d}=scenario(reply,{action:'compose',continuation:true,retry:true})
    const first=await d.resolve('微信给小陈发八点见')
    first.dispatched()
    first.onReceipt(failed?'目标应用正在主屏使用，已暂停。':'已点过发送，暂时没法核实结果，不会重复发。')
    const next=await d.resolve('那条再试一下')
    assert.equal(!!next.send,failed)
    if(failed)assert.deepEqual(next.send,first.send)
  }
})
test('前台只读探测只需核对聊天标题，发送后的查看仍要求气泡',()=>{
  const title={label:'recipient',x:501,y:87,confidence:1}
  assert.equal(transferPoint([title],6,'recipient',true).op,'chat')
  assert.equal(transferPoint([title],6,'recipient').op,'wait')
  assert.equal(transferPoint([title,{label:'发送',confidence:1}],6,'recipient',true).op,'wait')
})

test('微信按确认内容决策，模型无法改坐标、补齐缺失证据或再次发送',async()=>{
  const {decideTransfer}=await import('../src/tools/mobile/transfer.mjs')
  const rows=['发送给','发送','body','recipient'].map((label,i)=>({label,x:800-i*90,y:210+i*80,confidence:1}))
  const ask=async(_,input)=>{
    assert.equal(input.candidate,'send')
    return {op:'send',x:1,y:2}
  }
  assert.deepEqual(await decideTransfer(rows,3,'recipient',false,ask),{op:'send',x:710,y:290})
  for(const item of rows)
    assert.equal((await decideTransfer(rows.filter(x=>x!==item),3,'recipient',false,assert.fail)).op,'wait')
  assert.equal((await decideTransfer(rows,3,'recipient',true,assert.fail)).op,'wait')
  assert.equal((await decideTransfer(rows,4,'recipient',false,assert.fail)).op,'wait')
  assert.equal((await decideTransfer(rows,3,'recipient',false,async()=>({op:'stop'}))).op,'stop')
  assert.equal((await decideTransfer(rows,3,'recipient',false,async()=>({op:'pick'}))).op,'wait')
})

test('发送完成后另起一通接管微信，只核实对应聊天，不搬分享页或重发',()=>{
  for(const to of ['小林','文件传输助手']){
    let now=900,epoch=1
    const screen={cancel(){}},core=companionCore({memoryEpoch:()=>epoch},screen,undefined,()=>now)
    const commands=[]
    core.bind(Object.assign(new EventEmitter(),{readyState:1,terminate(){},send:x=>commands.push(JSON.parse(x.slice(7)))}))
    try{
      const send={to,body:'桃花开了'}
      mobileOpration(core,screen,{clock:()=>now}).wechat({send})
      core.event('screen-result:'+commands[0].id+':微信已确认分享。')
      now+=27000
      const next=mobileOpration(core,screen,{clock:()=>now})
      assert.equal(next.handoff('',core.recent()),undefined)
      assert.deepEqual(commands[1].viewChat,send)
      assert.equal(commands[1].wechat,undefined)
      assert.equal(commands[1].handoff,undefined)
      assert.match(next.handoff('微信'),/正在核对/)
      assert.equal(commands.length,2)
      assert.doesNotMatch(core.context(),/桃花开了|小林/)
      epoch++
      assert.equal(core.chatTarget(),undefined)
    }finally{core.close()}
  }
})

test('实时页面与历史回执独立，锁屏及断线后不用旧窗口',async()=>{
  const core=companionCore({}, {cancel(){}})
  const worker=Object.assign(new EventEmitter(),{readyState:1,terminate(){},send:x=>assert.equal(x,'pages?')})
  core.bind(worker)
  const report=data=>worker.emit('message',JSON.stringify(data),false)
  try{
    report({pages:[]})
    const ready=core.refreshPages()
    report({pages:[{app:'微信',display:'主屏',page:'分享页',body:'不应上传'},{app:'美团',display:'独立屏',page:'结算页'}]})
    await ready
    assert.match(core.context(),/主屏.*分享页.*独立屏.*结算页/)
    assert.doesNotMatch(core.context(),/不应上传/)
    report({locked:true,pages:[]})
    assert.equal(core.pageState().locked,true)
    assert.doesNotMatch(core.context(),/分享页/)
    worker.emit('close')
    assert.equal(core.pageState(),undefined)
  }finally{core.close()}
})

test('发送中要求切屏，保留原任务，确认后仅派发查看指令',()=>{
  const screen={cancel(){}},core=companionCore({},screen)
  const commands=[]
  core.bind(Object.assign(new EventEmitter(),{readyState:1,terminate(){},send:x=>commands.push(JSON.parse(x.slice(7)))}))
  try{
    const op=mobileOpration(core,screen)
    op.wechat({send:{to:'小林',body:'你好'}})
    assert.match(op.handoff('微信'),/发送完成后/)
    assert.equal(commands.length,1)
    core.event('screen-result:'+commands[0].id+':主屏微信已确认分享。')
    assert.deepEqual(commands[1].viewChat,commands[0].wechat)
    assert.equal(commands[1].wechat,undefined)
  }finally{core.close()}
})

test('只读补查按窗口证据区分分享页、会话列表和聊天页，过期观测不能覆盖新状态',async()=>{
  const {pageRole}=await import('../src/tools/mobile/parallel-check.mjs')
  const classify=(...labels)=>pageRole(labels.map(label=>({label,confidence:1})))
  assert.equal(classify('recipient','body','发送给'),'分享页')
  assert.equal(classify('recipient','body','通讯录','我','发现'),'会话列表')
  assert.equal(classify('recipient','body'),'聊天页')
  assert.equal(classify('recipient'),'页面未核实')
  let ticket
  const core=companionCore({}, {cancel(){}})
  const worker=Object.assign(new EventEmitter(),{readyState:1,terminate(){},send:x=>{ticket=x.slice(6)}})
  core.bind(worker)
  const report=data=>worker.emit('message',JSON.stringify(data),false)
  try{
    report({pages:[]})
    const ready=core.refreshPages(true)
    assert.ok(core.pageRequest(ticket))
    report({ticket,pages:[{app:'微信',display:'主屏',page:'会话列表'}]})
    await ready
    assert.equal(core.pageRequest(ticket),false)
    report({ticket,pages:[]})
    assert.equal(core.pageState().pages[0].page,'会话列表')
  }finally{core.close()}
})

test('后台分享后只核对目标聊天，主屏分享保持原屏，绝不重复派发正文',()=>{
  for(const display of ['main','secondary']){
    const screen={cancel(){}},core=companionCore({},screen)
    const sent=[]
    core.bind(Object.assign(new EventEmitter(),{readyState:1,terminate(){},send:x=>sent.push(JSON.parse(x.slice(7)))}))
    try{
      const send={to:'小林',body:'今天好'}
      mobileOpration(core,screen).wechat({send,background:display==='secondary'})
      const raw={version:1,display,operation:'messages.send',attempted:true,evidence:'share'}
      for(let i=0;i<2;i++)core.event('screen-result:'+sent[0].id+':ok',raw)
      assert.deepEqual(sent.map(x=>x.operation),['messages.send','chat.open'])
      assert.equal(!!sent[1].viewChat.verifyOnly,display==='secondary')
      assert.equal(sent[1].wechat,undefined)
      core.event('screen-verified:'+sent[1].id)
      if(display==='main')core.event('screen-moved:'+sent[1].id)
      core.event('screen-result:'+sent[1].id+':ok',{...raw,operation:'chat.open',attempted:false,evidence:'bubble'})
      assert.equal(core.recent().page,'聊天页')
      assert.equal(core.recent().display,display==='main'?'主屏':'独立屏')
    }finally{core.close()}
  }
})

test('查人只有本次已核实的聊天页可以接续，不能沿用旧正文',async()=>{
  for(const mode of ['chat','none','expired','interrupted']){
    const {d,tick}=scenario({action:'lookup',to:'ABC'},{action:'compose',app:'',body:'晚上好',continuation:true})
    const lookup=await d.resolve('查一下微信 ABC')
    if(mode==='expired')tick(91000)
    if(mode==='interrupted')d.clear()
    lookup.onReceipt('',{operation:'contacts.search',status:'observed',evidence:mode==='none'?'none':'chat',attempted:false})
    const result=await d.resolve('给他发晚上好')
    assert.deepEqual(result.send,mode==='chat'?{to:'ABC',body:'晚上好'}:undefined)
  }
})

test('主屏查找和发送绑定本轮明确指定的显示屏，后台和只在完成时接管不提前切屏',async()=>{
  for(const [text,task,main] of [
    ['主屏微信查小林',{action:'lookup',to:'小林',mainWeChat:'主屏'},true],
    ['主屏微信给群聊说你好',{action:'compose',app:'微信',to:'群聊',body:'你好',mainWeChat:'主屏'},true],
    ['后台微信查小林',{action:'lookup',to:'小林',mainWeChat:'主屏'},false],
    ['微信给小林说你好然后切到主屏',{action:'compose',app:'微信',to:'小林',body:'你好',show:'切到主屏'},false],
    ['在主屏外后台微信给小林说你好',{action:'compose',app:'微信',to:'小林',body:'你好',mainWeChat:'主屏',background:true},false]
  ]){
    const {d}=scenario(task)
    const message=await d.resolve(text)
    const screen={cancel(){}},core=companionCore({},screen)
    let command
    core.bind(Object.assign(new EventEmitter(),{readyState:1,terminate(){},send:x=>command=JSON.parse(x.slice(7))}))
    try{
      assert.ok(mobileOpration(core,screen).wechat(message,{diagnostic:!!message.lookup}))
      assert.equal(!!command.mainWeChat,main)
      if(task.action==='lookup')assert.deepEqual(command.wechat,{to:task.to,lookup:true})
    }finally{core.close()}
  }
})
test('ASR spacing can reuse speech but cannot authorize a draft action or stall a final turn',async()=>{
  const think=async(_,io)=>({answer:(await io.prefetch)?.content||'fresh'})
  think.prepare=async()=>undefined
  const d=mobileDialogue(null,{think,clock:()=>0})
  async function run(message,text='讲个故事'){
    think.prepare=async()=>message
    const preview=d.prepare('讲个 故事',{active:[]},new AbortController(),()=>{})
    return (await d.resolve(text,{preview})).answer
  }
  assert.equal(await run({content:'ready'}),'ready')
  assert.equal(await run({content:'wrong'},'不讲故事'),'fresh')
  assert.equal(await run({tool_calls:[{function:{name:'delegate'}}],content:'wrong'}),'fresh')
  assert.equal(await run(new Promise(()=>{})),'fresh')
})
