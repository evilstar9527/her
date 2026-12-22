import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {voiceMind,conversationalMind} from '../src/mind/dialogue.mjs'
import {companionCore} from '../src/core/mobile.mjs'
import {screens} from '../src/tools/mobile/screen.mjs'
import {relay} from '../src/channels/voice/call.mjs'
import {mobileDialogue} from '../src/tools/mobile/dialogue.mjs'

const tick=()=>new Promise(done=>setImmediate(done))
const call=(name,args={})=>({tool_calls:[{id:'id',type:'function',function:{name,arguments:JSON.stringify(args)}}]})
function scripted(...messages){
  const inputs=[]
  const think=voiceMind({key:async()=>'test',request:async(url,options)=>{
    inputs.push({...JSON.parse(options.body),url})
    return Response.json({choices:[{message:messages.shift()}]})
  }})
  return {think,inputs}
}
test('主模型先读记忆，再用同一对话回答；不会把背景或工具内容当新发言',async()=>{
  const {think,inputs}=scripted(call('memory',{operation:'get',workSpace:['personal'],goal:'回忆猫名',context:''}),{content:'是团子。'})
  const agent=mobileDialogue(assert.fail,{think})
  const result=await agent.resolve('那只猫呢？',{read:{memory:async()=>'团子'}})
  assert.equal(result.answer,'是团子。')
  assert.ok(inputs.every(i=>i.url==='https://api.deepseek.com/chat/completions' && i.thinking.type==='disabled'))
  assert.equal(inputs[0].messages.at(-1).content,'那只猫呢？')
  assert.equal(inputs[1].messages.at(-1).role,'tool')
  assert.equal(inputs[1].messages.at(-1).tool_call_id,'id')
  assert.equal(inputs[1].tools.some(t=>t.function.name==='memory'),true)
})
test('原生工具调用仍按本人原话核实收件人、正文，参数不能注入其他动作',async()=>{
  const args={goal:'发送指定消息',context:'',app:'微信',to:'团子',body:'你好'}
  const {think}=scripted(call('compose',args),call('compose',args),call('compose',{...args,action:'delegate'}))
  const agent=mobileDialogue(assert.fail,{think})
  assert.deepEqual((await agent.resolve('微信给团子发你好')).send,{to:'团子',body:'你好'})
  assert.equal((await agent.resolve('微信给小红发你好')).send,undefined)
  assert.equal((await agent.resolve('微信给团子发你好')).unavailable,true)
})
function connect(memory,screen,core){
  const frames=[],speech=[]
  const phone=Object.assign(new EventEmitter(),{send:data=>frames.push(data),close(){}})
  const cloud=Object.assign(new EventEmitter(),{send(){},terminate(){},async *replace(id,text){speech.push(text);yield Buffer.alloc(12)}})
  relay(phone,cloud,memory,assert.fail,assert.fail,screen,core)
  const emit=(type,data)=>cloud.emit('message',JSON.stringify({type,...data}))
  emit('session.updated',{provider:'doubao'})
  phone.emit('message','screen:v6',false)
  phone.emit('message','inbox:v1',false)
  let seq=0
  return {frames,speech,emit,pcm:data=>phone.emit('message',data,true),headset:()=>phone.emit('message','route:headset',false),close:()=>phone.emit('close'),played:()=>phone.emit('message','played:'+seq,false),
    async say(transcript){
      const item_id=String(++seq)
      emit('input_audio_buffer.speech_started',{item_id})
      emit('conversation.item.input_audio_transcription.completed',{item_id,transcript})
      await tick()
    }}
}
test('普通通话不先分类，主模型回答交豆包播报，播完才记忆，重连可延续',async()=>{
  const saved=[]
  const {think,inputs}=scripted({content:'团子，记住啦。'},{content:'团子呀。'})
  const memory={voiceMind:think,voiceContext:()=>'Companion',voiceTurn:()=>saved.join(),saveVoice:(_,q,a)=>saved.push(q,a)}
  const a=connect(memory)
  try{
    await a.say('猫叫团子')
    assert.deepEqual(a.speech,['团子，记住啦。'])
    assert.equal(saved.length,0)
    a.played()
    assert.equal(saved.length,2)
  }finally{a.close()}
  const b=connect(memory)
  try{
    await b.say('叫什么？')
    assert.match(inputs[1].messages[1].content,/猫叫团子/)
    assert.deepEqual(b.speech,['团子呀。'])
  }finally{b.close()}
})
test('打断会取消模型请求，旧操作不能迟到执行',async()=>{
  let resolve,signal
  const c=connect({voiceMind:async(input,io)=>{
    if(input.utterance==='先等等')return {answer:'好。'}
    signal=io.signal
    return new Promise(done=>{resolve=done})
  }})
  try{
    await c.say('帮我打开美团')
    await c.say('先等等')
    assert.equal(signal.aborted,true)
    resolve({tool:'phone',args:{app:'美团',mode:'open'}})
    await tick()
    assert.deepEqual(c.speech,['好。'])
    assert.ok(!c.frames.some(x=>String(x).startsWith('screen:')))
  }finally{c.close()}
})
test('主模型可调用后台工具，手机只收到一次命令，后续仍能聊天',async()=>{
  const {think}=scripted(call('mobile',{app:'美团',goal:'打开美团',context:'',operation:'start',access:'open'}),{content:'我还在。'})
  const c=connect({voiceMind:think})
  try{
    await c.say('打开美团')
    const actions=c.frames.filter(x=>String(x).startsWith('screen:{'))
    assert.equal(actions.length,1)
    assert.equal(JSON.parse(actions[0].slice(7)).app,'美团')
    c.played()
    await c.say('你还在吗')
    assert.equal(c.speech.at(-1),'我还在。')
  }finally{c.close()}
})
test('DeepSeek 官方接口不可用时独立切换到 Astra，读取记忆后不重复尝试故障模型',async()=>{
  let attempts=0,reads=0
  const think=voiceMind({key:async()=>'test',request:async(_,opts)=>{
    attempts++
    assert.equal(JSON.parse(opts.body).model,'deepseek-flash')
    return new Response(null,{status:503})
  },astra:async({model,messages})=>{
    assert.equal(model,'gpt-6.3-astra')
    return messages.at(-1).role==='tool'?{content:'团子。'}:call('memory',{operation:'get',workSpace:['personal'],goal:'回忆猫名',context:''})
  }})
  assert.deepEqual(await think({utterance:'猫叫什么？'},{memory:async()=>{reads++;return '团子'}}),{answer:'团子。'})
  assert.equal(attempts,1)
  assert.equal(reads,1)
})
test('无 DeepSeek 密钥时 Astra 工具仍通过相同参数验证',async()=>{
  const think=voiceMind({key:async()=>null,request:assert.fail,astra:async()=>call('group',{action:'send'})})
  await assert.rejects(think({utterance:'看看群消息'},{}),/invalid voice tool/)
})
test('实时语音首轮主模型输入已包含本轮语义候选，无需先调用工具',async()=>{
  const {think,inputs}=scripted({content:'记得。'})
  const c=connect({voiceMind:think,voiceContext:()=>'Companion',related:async q=>()=>q+'·湖边的橘猫',
    voiceTurn:(_,background)=>background?.()})
  try{
    await c.say('那只小动物呢')
    assert.match(inputs[0].messages[1].content,/那只小动物呢·湖边的橘猫/)
    assert.equal(inputs.length,1)
  }finally{c.close()}
})

const mobile=(goal,operation='start',search='')=>call('mobile',{goal,context:'优先附近',app:'美团',operation,search})
const status=()=>call('observe',{goal:'查询外卖进度',context:'',scope:'mobile'})
test('语音补充条件后执行完整目标，观察不能派单，任务 ID 不变',async()=>{
  const {think,inputs}=scripted(mobile('查看附近外卖'),mobile('找附近不要太辣的外卖','update'),
    mobile('找不要太辣的盖饭','update','盖饭'),status(),call('reply',{answer:'正在处理。'}),
    status(),call('reply',{answer:'有番茄盖饭。'}))
  const memory={voiceMind:think},screen=screens(),core=companionCore(memory,screen)
  const commands=[]
  const worker=Object.assign(new EventEmitter(),{readyState:1,terminate(){},send:s=>{
    if(s.startsWith('screen:{'))commands.push(JSON.parse(s.slice(7)))
  }})
  core.bind(worker)
  const c=connect(memory,screen,core)
  try{
    for(const line of ['帮我点个外卖。','不要太辣。','盖饭。']){
      await c.say(line)
      c.played()
    }
    assert.equal(inputs[0].tool_choice,'required')
    const task=core.plans.get(commands.at(-1).id)
    assert.equal(task.query,'盖饭')
    assert.equal(task.goal,'找不要太辣的盖饭')
    assert.equal(task.context,'优先附近')
    assert.ok(commands.every(cmd=>cmd.browse && !cmd.cart && !cmd.checkout && !cmd.showResult))
    assert.equal(commands.length,3)
    assert.equal(new Set(core.taskHistory().map(x=>x.id)).size,1)
    assert.equal(new Set(core.taskHistory().map(x=>x.runId)).size,3)
    await c.say('点好了吗？')
    assert.match(inputs.at(-1).messages[1].content,/priorGoals.*查看附近外卖.*找附近不要太辣的外卖/)
    assert.deepEqual(inputs.at(-1).tools.map(t=>t.function.name),['reply'])
    assert.match(inputs.at(-1).messages.at(-1).content,/正在处理/)
    c.played()
    core.event('screen-result:'+commands.at(-1).id+':附近有一份番茄盖饭')
    await tick()
    await c.say('现在呢？')
    assert.match(inputs.at(-1).messages.at(-1).content,/番茄盖饭/)
    assert.equal(commands.length,3)
  }finally{c.close();core.close()}
})

test('观察结果不能触发二次派单，包括提供商返回未声明的工具时',async()=>{
  const {think}=scripted(status(),call('work',{goal:'另开任务',context:'',operation:'start'}))
  await assert.rejects(think({utterance:'完成了吗'},{observe:()=>({items:[]})}),/invalid voice tool/)
})

test('通话里先读同一记忆再更正，更新缓存版本仍播报回执，不写私人聊天记录',async()=>{
  const args={workSpace:['personal'],goal:'更正猫名',context:''}
  const {think}=scripted(call('memory',{...args,operation:'get',query:'猫'}),
    call('memory',{...args,operation:'update',target:'memory:personal:1',value:'猫叫团子'}))
  let epoch=1
  const memory={voiceMind:think,memoryEpoch:()=>epoch,voiceContext:()=>'',voiceTurn:()=>'',saveVoice:assert.fail,
    notes(r,expected){
      if(r.operation==='get')return {items:[{id:'memory:personal:1',version:'v1',value:'猫叫小黑'}]}
      assert.equal(expected,'v1')
      assert.equal(r.value,'猫叫团子')
      epoch++
      return {changed:true,literal:'记忆已更新。'}
    }}
  const c=connect(memory)
  try{
    await c.say('猫的名字改成团子')
    assert.deepEqual(c.speech,['记忆已更新。'])
    assert.equal(epoch,2)
    c.played()
  }finally{c.close()}
})

test('耳机确认码经过统一工具分派仍绑定到刚播放的草稿，只能批准一次',async()=>{
  const args={goal:'发飞书',context:'',workSpace:['alpha'],operation:'send',to:'测试群',body:'开会'}
  const confirm=call('confirm',{goal:'确认草稿',context:''})
  const {think}=scripted(call('feishu',args),confirm,confirm)
  let approved=0
  const memory={voiceMind:think,voiceContext:()=>'',voiceTurn:()=>'',feishuDraft:async()=>({
    id:1,preview:'以本人身份发给测试群，开会',receipt:{id:'work:1'},approve(){approved++;return true}
  })}
  const c=connect(memory)
  try{
    c.headset()
    await c.say('飞书给测试群发开会')
    assert.equal(approved,0)
    const digits=c.speech[0].match(/数字，(.+)。/)[1]
    c.played()
    await c.say('确认执行'+digits)
    assert.equal(approved,1)
    c.played()
    await c.say('确认执行'+digits)
    assert.equal(approved,1)
  }finally{c.close()}
})

test('模型漏填操作范围时在派发前纠正，不自动提升权限',async()=>{
  const args={app:'美团',goal:'加入购物车',cart:'加入购物车',operation:'start',context:''}
  const missing=call('mobile',args)
  const {think,inputs}=scripted(missing,call('mobile',{...args,access:'operate'}))
  assert.equal((await think({utterance:args.goal},{signal:new AbortController().signal})).execution.access,'operate')
  assert.equal(inputs[1].messages.at(-1).role,'tool')
  const retry=scripted(missing,missing)
  assert.equal((await retry.think({utterance:args.goal},{signal:new AbortController().signal})).execution,undefined)
})

test('工作派发等待飞书时仍能连聊，任务结果只在当前回答播完后提示',async()=>{
  const ready=Promise.withResolvers(),saved=[]
  let started=0,report
  const {think}=scripted(call('work',{operation:'start',goal:'检查测试环境',context:'',workSpace:['alpha']}),
    {content:'好呀，聊小猫吧。'},{content:'我记得它叫团子。'})
  const memory={voiceMind:think,voiceContext:()=>'',saveVoice:(_,q)=>saved.push(q),
    subscribeVoice(fn){report=fn;return ()=>{}},
    async voiceSubmit(key,task,group,queued){
      started++
      await ready.promise
      queued(42)
      return {id:42,started:true}
    }}
  const c=connect(memory)
  try{
    await c.say('帮我查一下测试环境')
    assert.equal(started,1)
    await new Promise(resolve=>setTimeout(resolve,350))
    assert.deepEqual(c.speech,['我来处理。'])
    await c.say('我们聊小猫吧')
    assert.equal(c.speech.at(-1),'好呀，聊小猫吧。')
    c.played()
    await c.say('它叫什么')
    ready.resolve()
    await tick()
    report(42,'完成','测试环境正常。',true)
    await new Promise(resolve=>setTimeout(resolve,650))
    assert.equal(c.speech.length,3)
    c.played()
    await new Promise(resolve=>setTimeout(resolve,650))
    assert.deepEqual(c.speech.slice(2),['我记得它叫团子。','测试环境正常。'])
    assert.deepEqual(saved,['我们聊小猫吧','它叫什么'])
    assert.equal(started,1)
  }finally{ready.resolve();c.close()}
})

test('插话不取消已开始的只读调查，旧查询不能派发写操作',async()=>{
  for(const unsafe of [false,true]){
    const wait=Promise.withResolvers()
    let signal,submitted=0
    const c=connect({voiceMind:async({utterance},io)=>{
      if(utterance==='先聊会儿')return {answer:'我在。'}
      signal=io.signal
      await io.observe({tool:'observe',scope:'mobile',goal:'看看进度',context:''})
      await wait.promise
      return unsafe?{execution:{tool:'work',operation:'start',goal:'旧指令',context:''}}:{answer:'查询完成了。'}
    },voiceSubmit(){submitted++},saveVoice(){}})
    try{
      await c.say('看看进度')
      await c.say('先聊会儿')
      assert.equal(signal.aborted,false)
      assert.deepEqual(c.speech,['我在。'])
      c.played()
      wait.resolve()
      await new Promise(resolve=>setTimeout(resolve,700))
      assert.equal(submitted,0)
      assert.equal(c.speech.at(-1),unsafe?'这次查询没能拿到结果。':'查询完成了。')
    }finally{wait.resolve();c.close()}
  }
})

test('手机页面回传缓慢只影响主动看屏幕，普通聊天直接回答',async()=>{
  const ready=Promise.withResolvers()
  const memory={voiceMind:async({utterance,phone},io)=>{
    assert.equal(phone,undefined)
    if(utterance==='看看屏幕')return {answer:(await io.pages()).live.pages[0].app}
    return {answer:'我在。'}
  },saveVoice(){}}
  const screen=screens(),core=companionCore(memory,screen)
  core.refreshPages=()=>ready.promise
  core.pageState=()=>({pages:[{app:'美团'}]})
  const c=connect(memory,screen,core)
  try{
    await c.say('聊聊天')
    assert.deepEqual(c.speech,['我在。'])
    c.played()
    await c.say('看看屏幕')
    assert.equal(c.speech.length,1)
    ready.resolve()
    await tick()
    assert.equal(c.speech.at(-1),'美团')
  }finally{ready.resolve();c.close();core.close()}
})

test('工作提交尚未返回就挂断，共享核心继续等待同一笔回执',async()=>{
  const ready=Promise.withResolvers(),submitted=[]
  const {think}=scripted(call('work',{operation:'start',goal:'检查测试环境',context:'',workSpace:['alpha']}))
  const memory={voiceMind:think,voiceContext:()=>'',saveVoice(){},
    async voiceSubmit(key,task,group,queued){
      await ready.promise
      queued(43)
      submitted.push(key)
      return {id:43,started:true}
    }}
  const screen=screens(),core=companionCore(memory,screen),c=connect(memory,screen,core)
  try{
    await c.say('帮我查一下测试环境')
    c.close()
    const pending=core.inflight()
    assert.ok(pending)
    ready.resolve()
    await pending
    assert.equal(submitted.length,1)
    assert.deepEqual(c.speech,[])
  }finally{ready.resolve();core.close()}
})

test('语音预取只准备模型响应，最终文字、上下文一致才复用，绝不提前调用工具',async()=>{
  for(const changed of ['none','words','state']){
    const {think,inputs}=scripted(call('pages'),{content:'看到了。'})
    const agent=mobileDialogue(assert.fail,{think,clock:()=>1000})
    let reads=0,hits=0
    const base={active:[],context:{previous:'你好'}}
    const abort=new AbortController()
    const preview=agent.prepare('看看屏幕',base,abort,()=>hits++)
    await preview.response
    assert.equal(inputs.length,1)
    assert.equal(reads,0)
    const result=await agent.resolve(changed==='words'?'算了': '看看屏幕',{...base,
      ...(changed==='state'?{context:{previous:'最新状态'}}:{}),preview,
      signal:new AbortController().signal,read:{runtime:{review(){}},query:assert.fail,pages(){reads++;return {}}}})
    assert.equal(result.answer,'看到了。')
    assert.equal(reads,changed==='none'?1:0)
    assert.equal(hits,reads)
    assert.equal(inputs.length,2)
  }
})

test('相机仅接受当前语音授权，旧话题及文字入口不能触发',async()=>{
  const args={lens:'front',authorization:'看看我'}
  const {think,inputs}=scripted(call('camera',args),call('camera',args),{content:'你好'})
  const agent=mobileDialogue(assert.fail,{think})
  assert.equal((await agent.resolve('看看我')).camera,'front')
  assert.equal((await agent.resolve('你支持摄像头吗')).camera,undefined)
  await think({utterance:'看看我'},{signal:new AbortController().signal,textChannel:true})
  assert.ok(!inputs.at(-1).tools.some(t=>t.function.name==='camera'))
})

test('相机只接收当前请求的单张照片，取消或断线后迟到的照片作废',async()=>{
  const {cameraChannel}=await import('../src/tools/vision/camera.mjs')
  const sent=[],photos=[]
  const camera=cameraChannel({send:x=>sent.push(x)},()=>{},async(...args)=>{photos.push(args);return '蓝色。'})
  camera.receive('photo:v1')
  const first=camera.look('front','看看我',1)
  const prefix=sent[0].slice(0,-5)
  camera.reset()
  await first
  camera.receive('photo:v1')
  const second=camera.look('back','这是什么',1)
  const next=sent.at(-1).slice(0,-4)
  const jpeg=Buffer.from([255,216,255,1,255,217]).toString('base64')
  camera.receive(prefix+'+'+jpeg)
  camera.receive(prefix+'end')
  assert.equal(photos.length,0)
  camera.receive(next+'+'+jpeg.slice(0,4))
  camera.receive(next+'+'+jpeg.slice(4))
  camera.receive(next+'end')
  camera.receive(next+'end')
  assert.equal((await second).literal,'蓝色。')
  assert.equal(photos.length,1)
  assert.deepEqual(photos[0].slice(0,3),[jpeg,'这是什么','back'])
  assert.equal(camera.recent(2),undefined)
})

test('实际音频停顿才预取，最终转写之前不发声，同一轮只请求一次',async()=>{
  const {think,inputs}=scripted({content:'我在。'})
  let lookups=0
  const c=connect({voiceMind:think,related(){lookups++},saveVoice(){}})
  const item_id='turn1',transcript='你在吗？'
  try{
    c.emit('input_audio_buffer.speech_started',{item_id})
    c.emit('conversation.item.input_audio_transcription.delta',{item_id,transcript})
    for(let i=0;i<20;i++)c.pcm(Buffer.alloc(640,8))
    for(let i=0;i<10;i++)c.pcm(Buffer.alloc(640))
    await tick()
    assert.equal(inputs.length,0)
    c.pcm(Buffer.alloc(640))
    await tick()
    assert.equal(inputs.length,1)
    assert.deepEqual(c.speech,[])
    c.emit('conversation.item.input_audio_transcription.completed',{item_id,transcript})
    await tick()
    assert.deepEqual(c.speech,['我在。'])
    assert.equal(lookups,1)
    assert.equal(inputs.length,1)
  }finally{c.close()}
})

test('句尾补标点只复用纯对话，不能复用相机或其他操作',async()=>{
  for(const chat of [false,true]){
    const {think,inputs}=scripted(chat?call('reply',{answer:'来了。'}):call('camera',{authorization:'看看我',lens:'front'}),{content:'继续聊。'})
    const agent=mobileDialogue(assert.fail,{think,clock:()=>1000})
    let hits=0
    const preview=agent.prepare('看看我',{active:[]},new AbortController(),()=>hits++)
    await preview.response
    const result=await agent.resolve('看看我。',{preview,signal:new AbortController().signal})
    assert.equal(hits,chat?1:0)
    assert.equal(inputs.length,chat?1:2)
    assert.equal(result.answer,chat?'来了。':'继续聊。')
    assert.equal(result.camera,undefined)
  }
})

test('语义检索卡住不阻塞通话，迟到的候选不能进入下一句',async()=>{
  const slow=Promise.withResolvers()
  const c=connect({related:q=>q==='你好呀'?slow.promise:undefined,
    voiceMind:async({utterance})=>({answer:utterance==='你好呀'?'我在。':'继续聊吧。'}),saveVoice(){}})
  try{
    await c.say('你好呀')
    await new Promise(resolve=>setTimeout(resolve,450))
    assert.deepEqual(c.speech,['我在。'])
    await c.say('再说一句')
    slow.resolve(()=>'旧记忆')
    await tick()
    assert.deepEqual(c.speech,['我在。','继续聊吧。'])
  }finally{slow.resolve();c.close()}
})

test('聊天不刷新设备，预取后只改变页面采样时间仍复用，页面变化则重判',async()=>{
  for(const change of [false,true]){
    const {think,inputs}=scripted({content:'第一句。'},{content:'第二句。'})
    let probes=0,at=1,page='首页'
    const memory={voiceMind:think,voiceTurn:(_q,_b,frame)=>JSON.stringify(frame.mobile.current)}
    const screen=screens(),core=companionCore(memory,screen)
    const snapshot=core.snapshot
    core.snapshot=()=>({...snapshot(),current:{at,pages:[{page}]}})
    core.refreshPages=()=>{probes++}
    const c=connect(memory,screen,core)
    try{
      const data={item_id:'a',transcript:'今天好吗'}
      c.emit('input_audio_buffer.speech_started',data)
      c.emit('conversation.item.input_audio_transcription.delta',data)
      for(let i=0;i<11;i++)c.pcm(Buffer.alloc(640))
      await tick()
      assert.equal(inputs.length,1)
      at++
      if(change)page='详情'
      c.emit('conversation.item.input_audio_transcription.completed',data)
      await tick()
      assert.equal(probes,0)
      assert.deepEqual(c.speech,[change?'第二句。':'第一句。'])
      assert.equal(inputs.length,change?2:1)
    }finally{c.close();core.close()}
  }
})

test('发送请求通过真实语音工具接口一次交给微信执行器，不降级为只读搜索',async()=>{
  const {think}=scripted(call('compose',{goal:'发送',context:'',app:'微信',to:'abc',body:'晚上好'}))
  const agent=mobileDialogue(assert.fail,{think})
  const result=await agent.resolve('给abc发个微信说晚上好',{read:{execute:(_,adapt)=>adapt()}})
  assert.deepEqual(result.send,{to:'abc',body:'晚上好'})
  assert.equal(result.lookup,undefined)
})

test('语音追问后微信迟到回执与另一项只读任务共存，只有本人明确重试才重新派发',async()=>{
  const {mkdirSync,writeFileSync}=await import('node:fs')
  assert.match(process.env.HER_BRAIN,/her-test-brain-/)
  mkdirSync(process.env.HER_BRAIN+'/preferences',{recursive:true})
  writeFileSync(process.env.HER_BRAIN+'/preferences/general.md','- Companion 在实时语音中按我的明确指令发微信，收件人和正文明确后直接发送，不复述、不二次确认。缺少信息只问缺的部分。 <!-- pref:abcdef 2026-12-16 test -->')
  const {think,inputs}=scripted(
    call('compose',{goal:'发送',context:'',app:'微信',to:'演示',body:'测试正文'}),
    status(),call('reply',{answer:'还在处理。'}),mobile('找15元以内的苹果'),
    call('compose',{goal:'重试微信',context:'',continuation:true,retry:true}))
  const memory={voiceMind:think},screen=screens(),core=companionCore(memory,screen)
  const commands=[]
  core.bind(Object.assign(new EventEmitter(),{readyState:1,terminate(){},send:s=>{
    if(s.startsWith('screen:{'))commands.push(JSON.parse(s.slice(7)))
  }}))
  const c=connect(memory,screen,core)
  try{
    await c.say('给演示发微信说测试正文')
    c.played()
    assert.equal(commands.length,1)
    await c.say('刚才发了吗')
    c.played()
    await c.say('看看美团十五块钱以内的苹果')
    c.played()
    assert.equal(commands.length,2)
    core.event('screen-result:'+commands[0].id+':没能打开微信联系人搜索，没有发送。',{
      version:1,operation:'messages.send',attempted:false,display:'secondary',evidence:'none'})
    await c.say('刚才那条微信再试一次')
    const background=inputs.at(-1).messages[1].content
    assert.match(background,/没能打开微信联系人搜索/)
    assert.match(background,/刚才发了吗/)
    assert.match(background,/15元以内的苹果/)
    assert.match(background,/"failed":true/)
    assert.equal(commands.length,3)
    assert.deepEqual(commands[2].wechat,commands[0].wechat)
  }finally{c.close();core.close()}
})

test('缺少初始渠道只允许修正当前工具或询问，补齐后只派发一次',async()=>{
  const draft={goal:'发消息',context:'',to:'演示',body:'测试',background:true}
  const {think,inputs}=scripted(call('compose',draft),call('compose',{...draft,app:'微信'}))
  const agent=mobileDialogue(assert.fail,{think})
  const result=await agent.resolve('后台微信给演示发测试')
  assert.deepEqual(result.send,{to:'演示',body:'测试'})
  assert.deepEqual(inputs[1].tools.map(x=>x.function.name).sort(),['compose','reply'])
  const unsafe=scripted(call('compose',draft),mobile('其他任务'))
  await assert.rejects(unsafe.think({utterance:'后台微信给演示发测试'},{signal:new AbortController().signal}))
})

test('前台先理解接续对象，后台不能改写对话选定的任务',async()=>{
  for(const target of ['mobile:abc','mobile:xyz',null]){
    const messages=[target?call('revise',{goal:'换一份书单',target:'mobile:abc',operation:'update'}):call('reply',{answer:'换个故事吧。'}),
      call('mobile',{operation:'update',app:'阅读',goal:'更换书单',context:'',target})]
    const inputs=[]
    const think=conversationalMind({key:async()=>'test',request:async(_,opts)=>{
      inputs.push(JSON.parse(opts.body))
      return Response.json({choices:[{message:messages.shift()}]})
    }})
    let expanded=0
    const result=await think({utterance:'换成另一种吧',context:{
      thread:{messages:[{role:'user',content:'讲个故事'},{role:'assistant',content:'[未播完] 很久以前'}]},
      expand(){expanded++;return {execution:'后台日志'}},
      currentTasks:[{id:'mobile:abc',app:'阅读',state:'running',goal:'查找书单'}]}},{runtime:{}})
    assert.equal(inputs[0].messages.at(-2).role,'assistant')
    assert.match(inputs[0].messages.at(-2).content,/未播完/)
    assert.doesNotMatch(JSON.stringify(inputs[0]),/后台日志/)
    assert.ok(!inputs[0].tools.some(t=>t.function.name==='mobile'))
    assert.equal(!!result.execution,target==='mobile:abc')
    assert.equal(expanded,target?1:0)
    if(!target)assert.equal(result.answer,'换个故事吧。')
  }
})

test('前台观察不能调用写工具，继续任务不能被执行模型改为新建',async()=>{
  for(const name of ['inspect','revise']){
    const goal='接着处理刚才那件事'
    const messages=[call(name,name==='inspect'?{goal}:{goal,target:'work:1',operation:'resume'}),
      call('work',{goal,context:'',operation:'start'})]
    const think=conversationalMind({key:async()=>'test',request:async()=>Response.json({choices:[{message:messages.shift()}]})})
    const run=()=>think({utterance:goal,context:{currentTasks:[{id:'work:1',state:'paused'}]}},{runtime:{}})
    if(name==='inspect')await assert.rejects(run,/invalid voice tool/)
    else assert.equal((await run()).execution,undefined)
  }
})

test('同一回合的猜测只预取前台发言，绝不调用执行规划器',async()=>{
  let plans=0,requests=0
  const think=conversationalMind({key:async()=>'test',request:async()=>{
    requests++
    return Response.json({choices:[{message:call('delegate',{goal:'查询最近动态'})}]})
  }},async()=>{plans++;return {answer:'好的'}})
  const input={utterance:'查一下最近动态',context:{}}
  const prefetch=await think.prepare(input,new AbortController().signal)
  assert.equal(plans,0)
  assert.equal((await think(input,{prefetch})).answer,'好的')
  assert.equal(plans,1)
  assert.equal(requests,1)
})

test('会话检索后只可读取候选详情，答复格式错误不重派操作',async()=>{
  const id='codex:aaaaaaaaaaaa'
  const q={goal:'阅读当前会话',scope:'sessions',context:''}
  const {think,inputs}=scripted(call('observe',q),call('observe',{...q,target:id}),
    call('reply',{invalid:'x'}),call('reply',{answer:'看到了。'}))
  const reads=[]
  const result=await think({utterance:'查看当前会话'},{observe:r=>{
    reads.push(r.target)
    return r.target?{session:{recent:[]}}:{items:[{id,readOnly:true,host:'Mac'}]}
  }})
  assert.equal(result.answer,'看到了。')
  assert.deepEqual(reads,[undefined,id])
  assert.deepEqual(inputs[1].tools.find(x=>x.function.name==='observe').function.parameters.properties.target.enum,[id])
  for(const x of inputs.slice(2))assert.deepEqual(x.tools.map(t=>t.function.name),['reply'])
})

test('empty session search allows one read-only reformulation before candidate selection',async()=>{
  const id='codex:aaaaaaaaaaaa'
  const q={goal:'核对会话',scope:'sessions',context:''}
  const {think,inputs}=scripted(call('observe',{...q,query:'wrong'}),call('observe',q),
    call('observe',{...q,target:id}),call('reply',{answer:'看到了。'}))
  const result=await think({utterance:'查看会话'},{observe:r=>r.query?{items:[]}:r.target?
    {session:{recent:[]}}:{items:[{id,readOnly:true,host:'Mac'}]}})
  assert.equal(result.answer,'看到了。')
  assert.deepEqual(inputs[1].tools.map(x=>x.function.name).sort(),['observe','reply'])
  assert.equal(inputs[1].tools.find(x=>x.function.name==='observe').function.parameters.properties.target,undefined)
  assert.deepEqual(inputs[2].tools.find(x=>x.function.name==='observe').function.parameters.properties.target.enum,[id])
})
