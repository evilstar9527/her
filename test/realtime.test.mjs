import '../scripts/test-env.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import {relay} from '../src/channels/voice/call.mjs'
import {serve} from '../src/core/transport.mjs'
import { conversation } from '../src/core/conversation.mjs'

test('voice only stores the matching, completely played answer', async () => {
  const saved = [], sent = [], upstream = []
  const phone = Object.assign(new EventEmitter(),{send:v=>sent.push(v)})
  const cloud = Object.assign(new EventEmitter(),{send:v=>upstream.push(JSON.parse(v))})
  const emit = (type, data={}) => cloud.emit('message',JSON.stringify({type,...data}))
  relay(phone,cloud,{voiceContext:()=> 'Companion', saveVoice:(_,u,r)=>saved.push([u,r])})
  phone.emit('message',Buffer.alloc(10),true)
  assert.equal(upstream.length,0)
  emit('session.created')
  emit('session.updated')
  phone.emit('message',Buffer.alloc(10),true)
  assert.equal(upstream[1].type,'input_audio_buffer.append')
  const start = async id=>{
    emit('input_audio_buffer.speech_started',{item_id:id})
    emit('conversation.item.input_audio_transcription.completed',{item_id:id,transcript:'问'+id})
    await new Promise(resolve=>setImmediate(resolve))
    emit('response.created',{response:{id}})
  }
  await start('a')
  emit('response.audio.delta',{response_id:'a',delta:'AAE='})
  await start('b')
  emit('response.audio.delta',{response_id:'a',delta:'AAE='})
  emit('response.done',{response:{id:'a',status:'completed'}})
  emit('conversation.item.input_audio_transcription.completed',{item_id:'a',transcript:'错配'})
  emit('response.audio_transcript.done',{response_id:'b',transcript:'答b'})
  emit('response.done',{response:{id:'b',status:'completed'}})
  assert.deepEqual(sent,['ready','clear',Buffer.from([0,1]),'clear','end:2'])
  phone.emit('message','played:1',false)
  assert.deepEqual(saved,[])
  phone.emit('message','played:2',false)
  phone.emit('message','played:2',false)
  assert.deepEqual(saved,[['问b','答b']])
})
test('voice history survives restart and excludes commands and credentials',()=>{
  const m=conversation()
  m.saveVoice('1','晚霞像橘子','真好看')
  m.saveVoice('2','工作：一个工作请求','不应该保存')
  m.saveVoice('3','Bearer '+'a'.repeat(60),'敏感内容')
  const context=conversation().voiceContext()
  assert.match(context,/晚霞像橘子/)
  assert.doesNotMatch(context,/一个工作请求|敏感内容/)
})
test('reject binding to all interfaces',()=>{
  assert.throws(()=>serve({host:'0.0.0.0',peer:'127.0.0.1'}, {}, {}),/private IP/)
})

import fs from 'node:fs'
import path from 'node:path'
import { STATE_DIR } from '../src/infrastructure/config.mjs'
import { prepare } from '../src/mind/privacy.mjs'

test('voice searches the archive beyond 1000 turns, respecting forget and work boundaries',async()=>{
  const dir=fs.mkdtempSync(path.join(STATE_DIR,'archive-'))
  const rows=Array.from({length:1003},(_,i)=>({id:String(i),at:i+1,user:'你好',reply:'早'}))
  rows[0].user='小猫叫阿栗'
  rows[1].user='工作任务，检查小猫项目'
  fs.writeFileSync(path.join(dir,'conversation.jsonl'),rows.map(t=>JSON.stringify(t)).join('\n')+'\n')
  const m=conversation({dir,clock:()=>5000})
  const ask=()=>prepare({user:'小猫叫什么？'},m)
  assert.match(await ask(),/阿栗/)
  assert.doesNotMatch(await ask(),/小猫项目/)
  await m.chat('a','记住，小猫叫阿栗')
  await m.chat('b','忘记 #1')
  assert.doesNotMatch(await ask(),/阿栗/)
})
test('spoken reminder persists once and is delivered only when due',async()=>{
  const dir=fs.mkdtempSync(path.join(STATE_DIR,'remind-'))
  const now=Date.parse('2026-12-15T13:05:00+08:00'), at=Date.parse('2026-12-16T09:00:00+08:00')
  const m=conversation({dir,clock:()=>now})
  const request=user=>prepare({user,key:'turn-1'},m,now)
  for(const s of ['不要明天上午九点提醒我取快递','明天上午九点提醒我取快递吗？','明天提醒我取快递'])
    assert.match(await request(s),/仅为相关记忆/)
  assert.match(await request('明天上午九点提醒我取快递。'),/2026-12-16 09:00/)
  assert.match(await request('明天上午九点提醒我取快递。'),/已有记录/)
  const out=[], send=(_,s)=>out.push(s)
  const restarted=conversation({dir,clock:()=>now})
  await restarted.due(at,send)
  assert.deepEqual(out,['你让我提醒你的事，取快递'])
})
test('duplicate and late ASR events cannot duplicate a job or answer over an interruption',async()=>{
  let calls=0, finish
  const request=new Promise(resolve=>{finish=resolve}), sent=[]
  const phone=Object.assign(new EventEmitter(),{send:()=>{}})
  const cloud=Object.assign(new EventEmitter(),{send:v=>sent.push(JSON.parse(v))})
  relay(phone,cloud,{voiceContext:()=>'',voiceWork:()=>{calls++;return request}})
  const emit=(type,item_id)=>cloud.emit('message',JSON.stringify({type,item_id,transcript:'工作任务，整理日报'}))
  emit('input_audio_buffer.speech_started','a')
  const transcript='conversation.item.input_audio_transcription.completed'
  emit(transcript,'a')
  emit(transcript,'a')
  await new Promise(resolve=>setImmediate(resolve)) // allow the first draft to start
  emit('input_audio_buffer.speech_started','b')
  emit(transcript,'a')
  finish('等待确认')
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(calls,1)
  assert.equal(sent.length,0)
})

import { callJobs } from '../src/tasks/jobs.mjs'

test('only a complete readback on a headset arms the next exact, timely confirmation',async()=>{
  let n=0, now=0
  const jobs=callJobs({voiceSubmit:async()=>({id:12,approve(){n++;return true}})},assert.fail,()=>now)
  const draft=()=>jobs.draft('turn','整理日报')
  assert.equal((await draft()).played,undefined)
  jobs.route(true)
  const challenge=async()=>{
    const r=await draft()
    const code=r.literal.match(/数字，(.+)。$/)[1].replaceAll('，','')
    return {phrase:'确认执行'+code,play:r.played}
  }
  let c=await challenge()
  jobs.consume(c.phrase)
  c.play()
  jobs.consume('好')
  jobs.consume(c.phrase)
  c=await challenge()
  c.play()
  jobs.consume('不要'+c.phrase)
  jobs.consume(c.phrase)
  c=await challenge()
  c.play()
  now+=45001
  jobs.consume(c.phrase)
  c=await challenge()
  c.play()
  jobs.route(false)
  jobs.consume(c.phrase)
  assert.equal(n,0)
  jobs.route(true)
  c=await challenge()
  c.play()
  jobs.consume(c.phrase+'。')
  jobs.consume(c.phrase)
  assert.equal(n,1)
  c=await challenge()
  c.play()
  jobs.close()
  jobs.consume(c.phrase)
  assert.equal(n,1)
})

test('late first clause, concurrent chat, queued completion, interrupted announcement and hangup',async()=>{
  let done, unsubscribed=false, ran=0
  const spoken=[], sent=[], upstream=[], saved=[]
  const phone=Object.assign(new EventEmitter(),{send:v=>sent.push(v),close:assert.fail})
  const cloud=Object.assign(new EventEmitter(),{send:s=>upstream.push(JSON.parse(s)),terminate(){}})
  const emit=(type,data={})=>cloud.emit('message',JSON.stringify({type,...data}))
  const post=s=>phone.emit('message',s,false)
  const wait=ms=>new Promise(r=>setTimeout(r,ms))
  relay(phone,cloud,{
    voiceContext:()=>'',saveVoice:(_,u)=>saved.push(u),
    subscribeVoice:fn=>{done=fn;return ()=>{unsubscribed=true}},
    voiceSubmit:async(_,task)=>{assert.equal(task,'发日报给同事。');return {id:17,approve:()=>++ran}},
  },async text=>{spoken.push(text);return Buffer.alloc(4)})
  const start=item_id=>emit('input_audio_buffer.speech_started',{item_id})
  const asr=(item_id,transcript)=>emit('conversation.item.input_audio_transcription.completed',{item_id,transcript})
  emit('session.updated')
  post('route:headset')
  start('a')
  emit('input_audio_buffer.committed',{item_id:'a'})
  start('b')
  asr('a','工作任务。')
  asr('b','发日报给同事。')
  await wait(5)
  assert.equal(sent.at(-1),'end:2')
  post('played:2')
  const code=spoken[0].match(/数字，(.+)。$/)[1]
  start('c')
  asr('c','确认执行，'+code)
  await wait(5)
  assert.equal(ran,1)
  post('played:3')
  start('d')
  asr('d','今天好累')
  await wait(5)
  assert.equal(upstream.at(-1).type,'response.create')
  assert.match(upstream.at(-1).response.instructions,/已提交，等待工作结果/)
  assert.doesNotMatch(upstream.at(-1).response.instructions,/发日报给同事/)
  done(99,'无关任务')
  done(17,'已回复')
  done(17,'重复')
  emit('response.created',{response:{id:'d'}})
  emit('response.audio_transcript.done',{response_id:'d',transcript:'休息一下'})
  emit('response.done',{response:{id:'d',status:'completed'}})
  await wait(650)
  assert.equal(spoken.length,2)
  post('played:4')
  await wait(650)
  assert.deepEqual(spoken.slice(2),['工作17，已回复。'])
  start('e')
  asr('e','现在呢')
  await wait(5)
  assert.match(upstream.at(-1).response.instructions,/已回复/)
  assert.doesNotMatch(upstream.at(-1).response.instructions,/无关任务|重复/)
  emit('response.created',{response:{id:'e'}})
  emit('response.audio_transcript.done',{response_id:'e',transcript:'嗯'})
  emit('response.done',{response:{id:'e',status:'completed'}})
  post('played:6')
  await wait(650)
  assert.equal(spoken.length,3,'do not replay interrupted notices')
  assert.deepEqual(saved,['今天好累','现在呢'])
  phone.emit('close')
  assert.ok(unsubscribed)
})

test('stop, mute, echo, and empty input never start a reply or replay stale audio',async()=>{
  const down=[],up=[]
  const phone=Object.assign(new EventEmitter(),{send:v=>down.push(v),close:assert.fail})
  const cloud=Object.assign(new EventEmitter(),{send:v=>up.push(JSON.parse(v)),terminate(){}})
  const decisions=['reply','pause','pause','reply']
  relay(phone,cloud,{voiceContext:()=>'',saveVoice:assert.fail},assert.fail,()=>decisions.shift())
  const emit=(type,data={})=>cloud.emit('message',JSON.stringify({type,...data}))
  const say=async(item_id,transcript)=>{
    emit('input_audio_buffer.speech_started',{item_id})
    emit('conversation.item.input_audio_transcription.completed',{item_id,transcript})
    await new Promise(resolve=>setImmediate(resolve))
  }
  emit('session.updated')
  await say('a','讲个故事')
  emit('response.created',{response:{id:'a'}})
  emit('response.audio_transcript.delta',{response_id:'a',delta:'从前有一只小猫咪'})
  await say('b','助手，你给我闭嘴！')
  assert.equal(up.at(-1).type,'response.cancel')
  assert.equal(down.at(-1),'quiet')
  emit('response.audio.delta',{response_id:'a',delta:'AAE='})
  assert.equal(down.at(-1),'quiet')
  await say('c','别说了。')
  await say('d','从前有一只小猫咪')
  await say('e','')
  phone.emit('message','quiet',false)
  await say('f','打开微信')
  assert.equal(up.filter(x=>x.type==='response.create').length,1)
  phone.emit('message','resume',false)
  await say('g','你觉得闭嘴这两个字礼貌吗？')
  assert.equal(up.filter(x=>x.type==='response.create').length,2)
  emit('response.created',{response:{id:'g'}})
  for(let i=0;i<2;i++)emit('response.audio_transcript.delta',{response_id:'g',delta:'这句话听起来有点生硬。'})
  assert.equal(down.at(-1),'quiet')
  phone.emit('close')
})

test('model chooses the conversational floor from context and stale decisions cannot speak',async()=>{
  const up=[],down=[],states=[]
  const phone=Object.assign(new EventEmitter(),{send:v=>down.push(v),close:assert.fail})
  const cloud=Object.assign(new EventEmitter(),{send:v=>up.push(JSON.parse(v)),terminate(){}})
  let release
  const pending=new Promise(resolve=>{release=resolve})
  const answers=['listen','listen','reply','adjust',pending,'pause']
  relay(phone,cloud,{voiceContext:()=>'',saveVoice:assert.fail},assert.fail,async state=>{
    states.push(state)
    return answers.shift()
  })
  const emit=(type,data={})=>cloud.emit('message',JSON.stringify({type,...data}))
  const say=async(item_id,transcript)=>{
    emit('input_audio_buffer.speech_started',{item_id})
    emit('conversation.item.input_audio_transcription.completed',{item_id,transcript})
    await new Promise(resolve=>setImmediate(resolve))
  }
  emit('session.updated')
  phone.emit('message','actions:v1',false)
  await say('a','让我捋一下，你先当我的听众')
  await say('b','打开微信')
  assert.match(states[1]['当前模式'],/只听/)
  assert.equal(up.length,0)
  assert.ok(!down.some(x=>String(x).startsWith('action:')))
  await say('c','好了，换你了。')
  assert.equal(up.at(-1).type,'response.create')
  emit('response.created',{response:{id:'c'}})
  emit('response.audio_transcript.delta',{response_id:'c',delta:'先喝杯水吧'})
  await say('d','你刚刚已经说过好几遍了')
  assert.equal(states[3]['Companion 最近说过或被打断的话'],'先喝杯水吧')
  assert.match(up.at(-1).response.instructions,/换个角度/)
  await say('e','打开微信')
  await say('f','我想清净一会')
  release('reply')
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(down.at(-1),'quiet')
  assert.ok(!down.some(x=>String(x).startsWith('action:')))
  phone.emit('close')
})

test('shorter VAD still merges a pause after an unfinished phone command',async()=>{
  const down=[],goals=[]
  const phone=Object.assign(new EventEmitter(),{send:v=>down.push(v),close:assert.fail})
  const cloud=Object.assign(new EventEmitter(),{send(){},terminate(){}})
  relay(phone,cloud,{voiceContext:()=>''},assert.fail,async()=>'phone',{
    plan:async goal=>{goals.push(goal);return {app:'地图'}},
    start:p=>p,
  })
  const emit=(type,data={})=>cloud.emit('message',JSON.stringify({type,...data}))
  emit('session.updated')
  phone.emit('message','screen:v2',false)
  emit('input_audio_buffer.speech_started',{item_id:'a'})
  emit('input_audio_buffer.committed',{item_id:'a'})
  emit('conversation.item.input_audio_transcription.completed',{item_id:'a',transcript:'帮我打开'})
  await new Promise(resolve=>setTimeout(resolve,300))
  assert.deepEqual(goals,[])
  emit('input_audio_buffer.speech_started',{item_id:'b'})
  emit('conversation.item.input_audio_transcription.completed',{item_id:'b',transcript:'地图'})
  await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(goals,['帮我打开地图'])
  assert.equal(down.filter(s=>s.startsWith('screen:')).length,1)
  phone.emit('close')
})

function parallelCall(decide) {
  const up=[],down=[],saved=[]
  const phone=Object.assign(new EventEmitter(),{send:v=>down.push(v),close:assert.fail})
  const cloud=Object.assign(new EventEmitter(),{send:v=>up.push(JSON.parse(v)),terminate(){}})
  relay(phone,cloud,{voiceContext:()=> '上一轮已结束',voiceRecall:async()=> '查到了旧记忆',
    saveVoice:(_,u,r)=>saved.push([u,r])},assert.fail,decide)
  const emit=(type,data={})=>cloud.emit('message',JSON.stringify({type,...data}))
  emit('session.updated')
  const say=(item_id,transcript)=>{
    emit('input_audio_buffer.speech_started',{item_id})
    emit('input_audio_buffer.committed',{item_id})
    emit('conversation.item.input_audio_transcription.delta',{item_id,stash:'不完整的句子。'})
    emit('conversation.item.input_audio_transcription.completed',{item_id,transcript})
  }
  const answer=id=>{
    emit('response.created',{response:{id}})
    emit('response.audio.delta',{response_id:id,delta:'AAE='})
    emit('response.audio_transcript.done',{response_id:id,transcript:'回答'+id})
    emit('response.done',{response:{id,status:'completed'}})
  }
  return {up,down,saved,say,answer,phone}
}
const settleVoice=()=>new Promise(r=>setTimeout(r,190))
test('并行回答只用最终转写，分诊通过才播放，播完才记忆',async()=>{
  const gate=Promise.withResolvers()
  const {up,down,saved,say,answer,phone}=parallelCall(()=>gate.promise)
  say('a','满天星星真漂亮。')
  assert.equal(up[0].type,'response.create')
  assert.match(up[0].response.instructions,/满天星星/)
  assert.doesNotMatch(up[0].response.instructions,/不完整的句子/)
  answer('a')
  await settleVoice()
  assert.deepEqual(down,['ready','clear'])
  gate.resolve({choice:'reply'})
  await new Promise(r=>setImmediate(r))
  assert.deepEqual(down.slice(-2),[Buffer.from([0,1]),'end:1'])
  assert.equal(saved.length,0)
  phone.emit('message','played:1',false)
  assert.deepEqual(saved,[['满天星星真漂亮。','回答a']])
  phone.emit('close')
})
test('要求倾听时丢弃预生成，即使整段音频已到也不会发声',async()=>{
  const {down,say,answer,phone}=parallelCall(()=>({choice:'listen'}))
  say('a','我还想再讲一会儿。')
  answer('a')
  await settleVoice()
  assert.equal(down.at(-1),'quiet')
  assert.ok(!down.some(Buffer.isBuffer))
  phone.emit('close')
})
test('需要回忆时重新生成，延迟到达的旧 created 和音频不会串到新回答',async()=>{
  const {up,down,say,answer,phone}=parallelCall(()=>({choice:'reply',recall:true}))
  say('a','我们第一次见面是什么时候？')
  await settleVoice()
  assert.deepEqual(up.map(x=>x.type),['response.create','response.cancel','response.create'])
  assert.match(up.at(-1).response.instructions,/查到了旧记忆/)
  answer('old')
  assert.ok(!down.some(Buffer.isBuffer))
  answer('new')
  assert.equal(down.filter(Buffer.isBuffer).length,1)
  phone.emit('close')
})

test('分诊期间插话只听见后一句，迟到的决定不会补播',async()=>{
  const gate=Promise.withResolvers()
  const {down,say,answer,phone,saved}=parallelCall(ctx=>ctx['用户 最新发言'].includes('月亮')?gate.promise:{choice:'reply'})
  say('first','你觉得月亮好看吗？')
  answer('old')
  await settleVoice()
  say('second','我是说星星好看吗？')
  gate.resolve({choice:'reply'})
  answer('new')
  await settleVoice()
  assert.equal(down.filter(Buffer.isBuffer).length,1)
  phone.emit('message','played:2',false)
  assert.deepEqual(saved,[['我是说星星好看吗？','回答new']])
  phone.emit('close')
})

test('自然委托直接启动，只有发起通话播报结论，通话断开不再播报',async()=>{
  const listeners=new Set(), spoken=[], other=[], jobs=[]
  const memory={
    voiceContext:()=>'',recordVoice:assert.fail,
    subscribeVoice(fn){listeners.add(fn);return ()=>listeners.delete(fn)},
    voiceSubmit:async(key,text,group,watch)=>{
      jobs.push(text)
      watch(42)
      return {id:42,started:true}
    },
    taskSnapshot:()=>jobs.length?[{id:42,active:false}]:[]
  }
  const second=callJobs(memory,s=>other.push(s))
  second.route(true)
  const phone=Object.assign(new EventEmitter(),{send(){},close:assert.fail})
  const cloud=Object.assign(new EventEmitter(),{send(){},terminate(){}})
  relay(phone,cloud,memory,async s=>{spoken.push(s);return Buffer.alloc(4)},()=>({choice:'delegate'}))
  const emit=(type,data={})=>cloud.emit('message',JSON.stringify({type,...data}))
  emit('session.updated',{provider:'doubao'})
  emit('input_audio_buffer.speech_started',{item_id:'a'})
  emit('conversation.item.input_audio_transcription.completed',{item_id:'a',transcript:'帮我整理今天的日报'})
  await new Promise(r=>setImmediate(r))
  assert.deepEqual(jobs,['帮我整理今天的日报'])
  phone.emit('message','played:1',false)
  for(const fn of listeners) fn(42,'完成','今天完成了两个版本。',true)
  await new Promise(r=>setTimeout(r,650))
  assert.deepEqual(spoken,['我来处理。','今天完成了两个版本。'])
  assert.doesNotMatch(other.join(''),/两个版本/)
  phone.emit('close')
  second.close()
  assert.equal(listeners.size,0)
})

test('静默时只要手机继续送音频就保留通话，断流后仍可清理',t=>{
  t.mock.timers.enable({apis:['Date'],now:10000})
  const phone=Object.assign(new EventEmitter(),{send(){}})
  const cloud=Object.assign(new EventEmitter(),{send(){},terminate(){}})
  const expired=relay(phone,cloud,{})
  cloud.emit('message',JSON.stringify({type:'session.updated',provider:'doubao'}))
  for(let i=0;i<4;i++){
    t.mock.timers.tick(60000)
    assert.equal(expired(),false)
    phone.emit('message',Buffer.alloc(640),true)
  }
  t.mock.timers.tick(91000)
  assert.equal(expired(),true)
  phone.emit('close')
})

import {callLink} from '../src/channels/voice/link.mjs'
test('同一通话断网重连，旧连接失效，超时释放且只结算一次',t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const socket=()=>Object.assign(new EventEmitter(),{terminate(){this.emit('close',1006)},send(){},close(){}})
  const a=socket(),b=socket(),c=socket(),link=callLink('mine',a)
  const messages=[],closed=[]
  link.on('message',m=>messages.push(m)).on('close',code=>closed.push(code))
  a.terminate()
  assert.equal(link.resume('other',b),false)
  assert.equal(link.resume('mine',b),true)
  assert.equal(link.resume('mine',c),true)
  b.emit('message','old')
  c.emit('message','new')
  t.mock.timers.tick(30000)
  assert.deepEqual(messages,['new'])
  assert.deepEqual(closed,[])
  c.terminate()
  t.mock.timers.tick(25001)
  assert.equal(link.resume('mine',socket()),false)
  link.terminate()
  assert.deepEqual(closed,[1006])
})
test('通话重连后继续讨论第二条并承接建议，不写私聊或重复派单',async()=>{
  const spoken=[],submitted=[]
  let notify
  const memory={voiceContext:()=>'',recordVoice:assert.fail,saveVoice:assert.fail,
    subscribeVoice(fn){notify=fn},
    async voiceSubmit(key,text,g,watch,send,ref){submitted.push({text,ref});watch(submitted.length);return {started:true}},
    async answerRecall(q,ctx){
      assert.match(ctx,/调整超时/)
      assert.doesNotMatch(ctx,/123456|example.com/)
      if(q.includes('为什么'))assert.match(ctx,/先看延迟/)
      return '先看延迟。'
    }}
  const socket=()=>Object.assign(new EventEmitter(),{terminate(){},send(){},close:assert.fail})
  const first=socket(),phone=callLink('call',first),cloud=socket()
  relay(phone,cloud,memory,async s=>{spoken.push(s);return Buffer.alloc(4)},({['用户 最新发言']:q})=>({choice:q.startsWith('帮我')?'delegate':'reply'}))
  const emit=(type,data={})=>cloud.emit('message',JSON.stringify({type,...data}))
  emit('session.updated',{provider:'doubao'})
  async function say(item_id,transcript){
    emit('input_audio_buffer.speech_started',{item_id})
    emit('conversation.item.input_audio_transcription.completed',{item_id,transcript})
    await new Promise(r=>setImmediate(r))
    phone.emit('message','played:'+item_id,false)
  }
  await say('1','帮我分析日志')
  notify(1,'完成','两条建议。',true,()=>({task:'日志',detail:'1. 检查错误\n2. 调整超时\n验证码 123456\nhttps://example.com',route:'ubuntu'}))
  await new Promise(r=>setTimeout(r,650))
  phone.emit('message','played:2',false)
  first.emit('close',1006)
  phone.resume('call',socket())
  await say('3','第二条你怎么看？')
  await say('4','他为什么这么说？')
  await say('5','那就照这个改')
  assert.deepEqual(spoken,['我来处理。','两条建议。','先看延迟。','先看延迟。','我来处理。'])
  assert.equal(submitted.length,2)
  assert.equal(submitted[1].text,'那就照这个改')
  assert.equal(submitted[1].ref.route,'ubuntu')
  assert.match(submitted[1].ref.text,/先看延迟/)
  phone.terminate()
})

test('跨账号先澄清，只把选中的资料传给对应执行器，十分钟后遗忘',async()=>{
  let now=100,notify,activate
  const tasks=[]
  const jobs=callJobs({subscribeVoice(fn){notify=fn},async voiceSubmit(k,text,g,watch,send,ref){
    tasks.push({text,ref});watch(tasks.length);return {started:true}
  }},(_,start)=>{activate=start},()=>now)
  await jobs.draft('a','看未读')
  notify(1,'完成','两个账号',true,()=>({route:'mixed',sections:[
    {route:'codex',detail:'Studio 独有'},{route:'ubuntu',detail:'公司独有'}]}))
  assert.equal(jobs.recent(),false)
  activate()
  const ask=async s=>jobs.reference(s,{choice:'reply'})('b',new AbortController().signal)
  const question=await ask('那就照这个改')
  assert.equal(tasks.length,1)
  question.played()
  await ask('工作飞书')
  assert.equal(tasks[1].ref.route,'ubuntu')
  assert.match(tasks[1].ref.text,/公司独有/)
  assert.doesNotMatch(tasks[1].ref.text,/Studio/)
  now+=600001
  assert.equal(jobs.reference('第二条你怎么看'),undefined)
  jobs.close()
})

test('ASR inactivity rotates the upstream, discards late finals and accepts a fresh turn',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const log=[],sent=[]
  const phone=Object.assign(new EventEmitter(),{send:v=>sent.push(v)})
  const cloud=Object.assign(new EventEmitter(),{send(){},terminate(){},recover(){cloud.emit('reconnecting')}})
  relay(phone,cloud,{voiceContext:()=>'',metric:k=>log.push(k)})
  const emit=(type,data={})=>cloud.emit('message',JSON.stringify({type,...data}))
  const ready=()=>emit('session.updated',{provider:'doubao'})
  const start=item_id=>emit('input_audio_buffer.speech_started',{item_id})
  const partial=transcript=>emit('conversation.item.input_audio_transcription.delta',{item_id:'a',transcript})
  ready();start('a')
  t.mock.timers.tick(7000);partial('one')
  t.mock.timers.tick(7000);partial('one two')
  t.mock.timers.tick(7000);partial('one two')
  assert.ok(!log.includes('timeout'))
  t.mock.timers.tick(1001)
  assert.ok(log.includes('asrStalled')&&log.includes('reconnect'))
  ready()
  emit('conversation.item.input_audio_transcription.completed',{item_id:'a',transcript:'late'})
  assert.ok(!log.includes('asrFinal'))
  start('b')
  emit('conversation.item.input_audio_transcription.completed',{item_id:'b',transcript:'新问题'})
  assert.equal(log.filter(x=>x==='asrFinal').length,1)
  phone.emit('close')
})
