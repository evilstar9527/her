import '../scripts/test-env.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { config } from '../src/infrastructure/config.mjs'
import { duplex,connectDoubao } from '../src/channels/voice/doubao.mjs'
import {relay} from '../src/channels/voice/call.mjs'
import {callLimit} from '../src/core/transport.mjs'
import { upstream } from '../src/channels/voice/upstream.mjs'

const tick=()=>new Promise(resolve=>setImmediate(resolve))
function setup(decide=()=>({choice:'reply'}),overrides={},render=async()=>Buffer.from([3,4])) {
  const down=[],up=[],saved=[]
  const raw=Object.assign(new EventEmitter(),{readyState:1,send:x=>up.push(JSON.parse(x)),terminate(){}})
  const phone=Object.assign(new EventEmitter(),{send:x=>down.push(x),close:assert.fail})
  const bus=duplex(raw,'Companion',overrides.voiceRevision?.())
  const cloud=upstream(bus,()=>Promise.reject())
  if (!overrides.native) cloud.replace=undefined
  relay(phone,cloud,{voiceTurn:()=>'',voiceContext:()=>'',saveVoice:(_,u,r)=>saved.push([u,r]),...overrides},
    render,decide)
  const emit=(type,data={})=>raw.emit('message',JSON.stringify({type,...data}))
  raw.emit('open')
  emit('session.created')
  function say(item_id,text) {
    emit('conversation.item.input_audio_transcription.started',{item_id})
    emit('conversation.item.input_audio_transcription.completed',{item_id,text})
  }
  function audio(id,delta='AQI='){
    const ids={question_id:id,response_id:'r'+id}
    emit('response.output_text.done',{...ids,text:'答'+id})
    emit('response.output_audio.started',ids)
    emit('response.output_audio.delta',{delta})
    emit('response.output_audio.done',ids)
  }
  return {phone,emit,say,audio,up,down,saved}
}
test('豆包音频和文字在分诊通过后放行，播放完成写入一次',async()=>{
  const gate=Promise.withResolvers()
  const {phone,say,audio,up,down,saved}=setup(()=>gate.promise)
  assert.equal(up[0].session.audio.output.format.type,'pcm_s16le')
  phone.emit('message',Buffer.alloc(640),true)
  assert.equal(up[1].type,'input_audio_buffer.append')
  say('a','看星星')
  audio('a')
  assert.deepEqual(down,['ready','clear'])
  gate.resolve({choice:'reply'})
  await tick()
  assert.deepEqual(down.slice(-2),[Buffer.from([1,2]),'end:1'])
  assert.equal(saved.length,0)
  phone.emit('message','played:1',false)
  assert.deepEqual(saved,[['看星星','答a']])
  assert.equal(up.length,2)
  phone.emit('close')
})
test('打断后不接受无归属音频、旧问题和静音请求的回话',async()=>{
  const {phone,emit,say,audio,down}=setup(ctx=>ctx['用户 最新发言']==='先安静'?'pause':'reply')
  say('a','你好')
  await tick()
  say('b','你好啊')
  await tick()
  emit('response.output_audio.delta',{delta:'AAAA'})
  audio('a','AAAA')
  audio('b')
  say('c','先安静')
  audio('c')
  await tick()
  assert.equal(down.at(-1),'quiet')
  assert.deepEqual(down.filter(Buffer.isBuffer),[Buffer.from([1,2])])
  phone.emit('close')
})
test('豆包自动回复不能替代真实工具结果或检索结果',async()=>{
  const {phone,say,audio,down,saved}=setup(()=>({choice:'reply',recall:true}),{
    voiceRecall:()=> '旧记录',answerRecall:(_,h)=>{assert.match(h,/旧记录/);return '记得那天'},
    voiceReminder:()=> '已设置',
  })
  say('x','还记得那天吗')
  audio('x')
  await tick()
  phone.emit('message','played:1',false)
  say('y','十分钟后提醒我喝水')
  audio('y')
  await tick()
  assert.deepEqual(saved,[['还记得那天吗','记得那天']])
  assert.deepEqual(down.filter(Buffer.isBuffer),[Buffer.from([3,4]),Buffer.from([3,4])])
  phone.emit('close')
})
test('豆包默认长期通话，不再受五分钟试用限制，耗尽当日额度后拒绝连接',async()=>{
  assert.equal(config.companion.voice.realtime,'doubao')
  assert.equal(callLimit(0),900)
  assert.equal(callLimit(300),900)
  assert.equal(callLimit(3500),100)
  assert.equal(callLimit(3600),0)
  assert.equal(callLimit(-100),0)
  await assert.rejects(connectDoubao({},{}),/凭据/)
})

test('豆包重连重建同一语音模型的会话，不重放之前的麦克风音频',async()=>{
  const frames=[]
  const socket=()=>Object.assign(new EventEmitter(),{readyState:1,send:s=>frames.push(JSON.parse(s)),terminate(){}})
  const first=socket(),second=socket()
  const ready=new Promise(resolve=>second.once('attach',resolve))
  const bus=upstream(duplex(first,'第一次'),async()=>{
    const next=duplex(second,'重新加载近况')
    second.emit('attach')
    return next
  },[0])
  first.emit('open')
  bus.send(JSON.stringify({type:'input_audio_buffer.append',audio:'AAA='}))
  first.emit('close')
  await ready
  await tick()
  second.emit('open')
  assert.deepEqual(frames.map(f=>f.type),['session.create','input_audio_buffer.append','session.create'])
  assert.equal(frames[2].session.model,frames[0].session.model)
  assert.equal(frames[2].session.instructions,'重新加载近况')
  bus.terminate()
})

test('通话中外部消息更新时丢弃豆包旧答，只在新回答听完后记忆并重建会话',async()=>{
  let version='v0',context
  const metrics=[]
  const {phone,say,audio,down,saved}=setup(undefined,{
    voiceRevision:()=>version,voiceTurn:()=> '手机更新：改去西湖',
    answerRecall:(_,s)=>{context=s;return '去西湖'},metric:k=>metrics.push(k),
  })
  phone.emit('message','meter:v1',false)
  version='v1'
  say('a','我想去哪里')
  version='v2'
  audio('a')
  await tick()
  phone.emit('message','audible:1',false)
  assert.deepEqual(saved,[])
  say('b','那刚才改成哪里了')
  audio('b')
  await tick()
  assert.match(context,/西湖/)
  assert.deepEqual(down.filter(Buffer.isBuffer).at(-1),Buffer.from([3,4]))
  phone.emit('message','played:2',false)
  phone.emit('close')
  assert.deepEqual(saved,[['那刚才改成哪里了','去西湖']])
  assert.deepEqual(metrics.filter(k=>['first','audible','interrupt','played'].includes(k)),['first','audible','interrupt','first','played'])
})
test('换会话时只缓冲新麦克风帧，不重复派单或播旧音频',async()=>{
  const sent=[]
  const socket=()=>Object.assign(new EventEmitter(),{readyState:1,send:x=>sent.push(JSON.parse(x)),terminate(){}})
  const old=socket(),next=socket(),bus=upstream(old,async()=>next)
  bus.refresh()
  bus.send(JSON.stringify({type:'response.create'}))
  bus.send(JSON.stringify({type:'input_audio_buffer.append',audio:'new'}))
  await tick()
  assert.equal(sent.length,0)
  next.emit('message',JSON.stringify({type:'session.updated'}))
  assert.deepEqual(sent,[{type:'input_audio_buffer.append',audio:'new'}])
  bus.terminate()
})

test('临时转写仅提前分诊，最终文本变了就重判，不执行半句',async()=>{
  const asked=[]
  const {emit,phone,down}=setup(ctx=>{
    const text=ctx['用户 最新发言']
    asked.push(text)
    return text==='先听我说。'?'listen':'reply'
  })
  const part=(type,text)=>emit('conversation.item.input_audio_transcription.'+type,{item_id:'p',delta:text,text})
  part('started')
  part('delta','你好。')
  part('delta','你好。')
  await tick()
  assert.deepEqual(asked,['你好。'])
  assert.deepEqual(down,['ready','clear'])
  part('completed','先听我说。')
  await tick()
  assert.deepEqual(asked,['你好。','先听我说。'])
  assert.equal(down.at(-1),'quiet')
  phone.emit('close')
})

test('记忆回答生成中插话会取消旧请求，迟到异常不让新一轮静音',async()=>{
  let signal
  const {say,phone,down,saved}=setup(()=>({choice:'reply',recall:true}),{
    answerRecall:(text,history,s)=>{
      if (text==='第二句') return '新回答'
      signal=s
      return new Promise((_,reject)=>s.addEventListener('abort',()=>reject(s.reason)))
    }
  })
  say('a','第一句')
  await tick()
  say('b','第二句')
  await tick()
  assert.ok(signal.aborted)
  assert.ok(!down.includes('quiet'))
  assert.equal(down.at(-1),'end:2')
  phone.emit('message','played:2',false)
  assert.deepEqual(saved,[['第二句','新回答']])
  phone.emit('close')
})

test('耳机持续人声在云端识别前清空播放；单次冲击、稳定音、旧回执不触发操作',async()=>{
  const gate=Promise.withResolvers()
  let signal
  const {say,phone,down,saved}=setup(()=>({choice:'reply',recall:true}),{
    answerRecall:()=> '第一句话'
  },async function* (_,s) {
    signal=s
    yield Buffer.from([1,2])
    await gate.promise
    yield Buffer.from([3,4])
  })
  phone.emit('message','route:headset',false)
  say('a','我们刚聊了什么')
  await tick()
  const frame=volume=>{
    const b=Buffer.alloc(640)
    for(let i=0;i<320;i++)b.writeInt16LE(Math.round(volume*Math.sin(2*Math.PI*i/80)),2*i)
    phone.emit('message',b,true)
  }
  const spike=Buffer.alloc(640)
  spike.writeInt16LE(31000)
  phone.emit('message',spike,true)
  for(let i=0;i<10;i++)frame(1500)
  assert.ok(!signal.aborted)
  for(let i=0;i<8;i++)frame(0)
  for(const level of [1200,1800,2400,2000])frame(level)
  assert.ok(signal.aborted)
  gate.resolve()
  await tick()
  assert.equal(down.at(-1),'clear')
  phone.emit('message','played:1',false)
  assert.deepEqual(saved,[])
  assert.deepEqual(down.filter(Buffer.isBuffer),[Buffer.from([1,2])])
  phone.emit('close')
})

test('回忆只播当前豆包连接里的替换音频，原回答与无关分片不混入，播完才入库',async()=>{
  const {phone,emit,say,audio,up,down,saved}=setup(()=>({choice:'reply',recall:true}),{
    native:true,answerRecall:()=> '我记得，叫阿栗。'
  })
  say('a','小猫叫什么？')
  audio('a')
  await tick()
  assert.deepEqual(up.slice(-2),[
    {type:'speech_text_buffer.replacement.append',text:'我记得，叫阿栗。'},
    {type:'speech_text_buffer.replacement.commit'}
  ])
  const ids={question_id:'a',response_id:'r2'}
  emit('response.output_audio.started',{...ids,tts_type:'default'})
  emit('response.output_audio.delta',{delta:'AAAA'})
  emit('response.output_audio.started',{...ids,tts_type:'chat_tts_text'})
  emit('response.output_audio.delta',{response_id:'old',delta:'AAAA'})
  emit('response.output_audio.delta',{delta:'BQY='})
  emit('response.output_audio.done',ids)
  await tick()
  assert.deepEqual(down.filter(Buffer.isBuffer),[Buffer.from([5,6])])
  assert.equal(down.at(-1),'end:1')
  assert.deepEqual(saved,[])
  phone.emit('message','played:1',false)
  assert.deepEqual(saved,[['小猫叫什么？','我记得，叫阿栗。']])
  phone.emit('close')
})

test('回忆中插话立即停，旧替换流的尾音、回执不能覆盖新一句',async()=>{
  const {phone,emit,say,audio,down,saved}=setup(c=>({choice:'reply',recall:c['用户 最新发言']==='之前呢'}),{
    native:true,answerRecall:q=>q==='之前呢'?'旧答':'答b'
  })
  say('a','之前呢')
  await tick()
  const ids={question_id:'a',response_id:'old'}
  emit('response.output_audio.started',{...ids,tts_type:'chat_tts_text'})
  emit('response.output_audio.delta',{delta:'BQY='})
  await tick()
  say('b','换话题')
  emit('response.output_audio.delta',{delta:'AAAA'})
  emit('response.output_audio.done',ids)
  phone.emit('message','played:1',false)
  audio('b','AAAA')
  await tick()
  const next={question_id:'b',response_id:'new'}
  emit('response.output_audio.started',{...next,tts_type:'chat_tts_text'})
  emit('response.output_audio.delta',{delta:'AQI='})
  emit('response.output_audio.done',next)
  await tick()
  assert.deepEqual(down.filter(Buffer.isBuffer),[Buffer.from([5,6]),Buffer.from([1,2])])
  assert.ok(!down.includes('quiet'))
  phone.emit('message','played:2',false)
  assert.deepEqual(saved,[['换话题','答b']])
  phone.emit('close')
})

test('半句稍等，接着说时合并处理，完整问题不额外等待',async()=>{
  const {phone,say,audio,down,saved}=setup(()=>({choice:'reply'}),{answerRecall:q=>'听到'+q})
  say('a','我想说的是。')
  audio('a')
  await new Promise(resolve=>setTimeout(resolve,100))
  assert.deepEqual(down,['ready','clear'])
  say('b','我们去散步吧。')
  audio('b')
  await tick()
  assert.equal(down.at(-1),'end:2')
  phone.emit('message','played:2',false)
  assert.deepEqual(saved,[['我想说的是，我们去散步吧。','听到我想说的是，我们去散步吧。']])
  phone.emit('close')
})

test('语义判为没讲完时保留话头，叫停独立处理，不能补播或触发动作',async()=>{
  const heard=[]
  const {say,audio,down,phone}=setup(ctx=>{
    heard.push(ctx['用户 最新发言'])
    return heard.length===1?'hold':'pause'
  })
  say('a','今天最让我意外的就是。')
  audio('a')
  await tick()
  assert.deepEqual(down,['ready','clear'])
  say('b','停一下。')
  await tick()
  assert.deepEqual(heard,['今天最让我意外的就是。','停一下。'])
  assert.equal(down.at(-1),'quiet')
  assert.equal(down.filter(Buffer.isBuffer).length,0)
  phone.emit('close')
})

test('原音色无音频时用同一连接独立重试，已有首包后不从头再说',async()=>{
  for(const started of [false,true]){
    const {say,emit,phone,down}=setup(()=>({choice:'reply',recall:true}),{
      native:true,answerRecall:()=> '小猫叫阿栗'
    })
    say('a','还记得吗？')
    await tick()
    const ids={question_id:'a',response_id:'replacement'}
    emit('response.output_audio.started',{...ids,tts_type:'chat_tts_text'})
    if (started) {
      emit('response.output_audio.delta',{delta:'BQY='})
      await tick()
      emit('response.output_audio.delta',{delta:'AQ=='})
    } else emit('response.output_audio.done',ids)
    await tick()
    if (!started) {
      const retry={question_id:'new',response_id:'retry'}
      emit('response.output_audio.started',{...retry,tts_type:'chat_tts_text'})
      emit('response.output_audio.delta',{delta:'Bwg='})
      emit('response.output_audio.done',retry)
      await tick()
    }
    assert.deepEqual(down.filter(Buffer.isBuffer),[Buffer.from(started?[5,6]:[7,8])])
    // A failed chunk clears its own playback without muting the call.
    assert.equal(down.at(-1),started?'clear':'end:1')
    phone.emit('close')
  }
})

test('接单和异步结论都在同一豆包连接播放，忽略旧音频',async()=>{
  let finish
  const {say,emit,up,down,phone}=setup(()=>({choice:'group'}),{
    native:true,resolveGroup:()=>({task:'查未读',group:{inbox:true}}),
    subscribeVoice(fn){finish=fn;return ()=>{}},
    voiceSubmit(k,t,g,watch){watch(8);return {id:8,started:true}}
  },assert.fail)
  const speak=(question_id,response_id,delta)=>{
    const ids={question_id,response_id}
    emit('response.output_audio.started',{...ids,tts_type:'chat_tts_text'})
    emit('response.output_audio.delta',{delta})
    emit('response.output_audio.done',ids)
  }
  say('a','看看飞书消息')
  await tick()
  assert.equal(up.at(-1).type,'speech_text_buffer.replacement.commit')
  speak('a','r1','AQI=')
  await tick()
  phone.emit('message','played:1',false)
  finish(8,'查完了','请核对排期。',true)
  await new Promise(r=>setTimeout(r,650))
  assert.deepEqual(up.at(-1),{type:'speech_text_buffer.commit',text:'请核对排期。'})
  speak('a','r1','AAAA')
  speak('fresh','r2','AwQ=')
  await tick()
  assert.deepEqual(down.filter(Buffer.isBuffer),[Buffer.from([1,2]),Buffer.from([3,4])])
  phone.emit('close')
})

test('连着打断两次保留用户原话，不把未播完的回答当成共同记忆',async()=>{
  const contexts=[]
  const {say,audio,phone,down,saved}=setup(undefined,{
    answerRecall:(q,h)=>{contexts.push(h);return '最后选蓝色'}
  })
  say('a','周末我想给小猫买个窝')
  audio('a')
  await tick()
  say('b','我喜欢蓝色')
  await tick()
  say('c','那你觉得应该买什么')
  await tick()
  assert.match(contexts.at(-1),/小猫.*蓝色/)
  assert.doesNotMatch(contexts.at(-1),/最后选|答a/)
  assert.equal(down.at(-1),'end:3')
  phone.emit('message','played:3',false)
  assert.deepEqual(saved,[['那你觉得应该买什么','最后选蓝色']])
  phone.emit('close')
})

test('只听模式跨越短暂掉线保留话题，撤回记忆后不再引用',async()=>{
  let version=0
  const contexts=[]
  const phone=Object.assign(new EventEmitter(),{send(){},close:assert.fail})
  const cloud=Object.assign(new EventEmitter(),{send(){},terminate(){},refresh(){
    this.emit('refreshed','{}')
  }})
  relay(phone,cloud,{
    memoryEpoch:()=>version,voiceContext:()=>'',answerRecall:(_,h)=>{contexts.push(h);return '明白'}
  },async()=>Buffer.from([1,2]),s=>s['用户 最新发言'].includes('听我说')?'listen':{choice:'reply',recall:true})
  const emit=(type,data)=>cloud.emit('message',JSON.stringify({type,...data}))
  emit('session.updated',{provider:'doubao'})
  function say(item_id,transcript){
    emit('input_audio_buffer.speech_started',{item_id})
    emit('conversation.item.input_audio_transcription.completed',{item_id,transcript})
  }
  say('a','先听我说，我给小猫取名叫阿栗')
  await tick()
  phone.emit('offline')
  phone.emit('online')
  say('b','这个名字好听吗')
  await tick()
  assert.match(contexts.at(-1),/阿栗/)
  version++
  say('c','换个话题吧')
  await tick()
  assert.doesNotMatch(contexts.at(-1),/阿栗/)
  phone.emit('close')
})

test('一个工具报错不挂断也不静音，下一句继续使用原通话',async()=>{
  const {say,audio,phone,down}=setup(undefined,{
    voiceReminder:()=>{throw Error('unavailable')}
  })
  say('a','十分钟后提醒我喝水')
  await tick()
  assert.ok(!down.includes('quiet'))
  say('b','聊聊天吧')
  audio('b')
  await tick()
  assert.equal(down.at(-1),'end:2')
  phone.emit('close')
})

test('恢复成功后下一次断线仍有独立重试次数，旧连接不能影响新会话',async()=>{
  const socket=()=>Object.assign(new EventEmitter(),{readyState:1,terminate(){},send(){}})
  let current=socket()
  const bus=upstream(current,async()=>current=socket(),[0])
  bus.on('close',assert.fail)
  for(let i=0;i<4;i++){
    const old=current
    old.emit('close')
    await new Promise(r=>setTimeout(r,10))
    assert.notEqual(current,old)
    current.emit('message',JSON.stringify({type:'session.updated'}))
    old.emit('close')
  }
  bus.terminate()
})

test('分诊还没返回就接着说话，前一句仍可用于理解指代，迟到决策不执行',async()=>{
  const gate=Promise.withResolvers()
  let history
  const {say,phone,down}=setup(s=>s['用户 最新发言'].includes('橘猫')?gate.promise:'reply',{
    answerRecall:(_,ctx)=>{history=ctx;return '是只橘猫'},voiceSubmit:assert.fail
  })
  say('first','楼下有只橘猫')
  await tick()
  say('second','你猜它是什么颜色')
  await tick()
  gate.resolve('delegate')
  await tick()
  assert.match(history,/楼下有只橘猫/)
  assert.equal(down.at(-1),'end:2')
  phone.emit('close')
})

test('普通回复分类遗漏长期话题时，先核对本轮记忆，拦住旧音频',async()=>{
  let consulted=false
  const {phone,say,audio,down,saved}=setup(()=>({choice:'reply',recall:false}),{
    needsRecall:q=>q.includes('在想'),
    voiceRecall:(_,enabled)=>enabled?'想到蓝晒':'',
    answerRecall:(_,history)=>{consulted=history.includes('想到蓝晒');return '我在想蓝晒。'}
  })
  say('t','你最近在想什么')
  audio('t')
  await tick()
  assert.ok(consulted)
  assert.deepEqual(down.filter(Buffer.isBuffer),[Buffer.from([3,4])])
  phone.emit('message','played:1',false)
  assert.deepEqual(saved,[['你最近在想什么','我在想蓝晒。']])
  phone.emit('close')
})
