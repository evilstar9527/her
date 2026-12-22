import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {thread,interaction} from '../src/core/thread.mjs'
import {conversation} from '../src/core/conversation.mjs'
import {feedbackQueue} from '../src/channels/voice/background.mjs'
import {mkdtempSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

test('同一份记录跨通话、文字入口、重启和跨天，迟到回复不替换新话题',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'thread-'))
  let now=Date.now()
  const make=()=>conversation({dir,root:dir,clock:()=>now,answer:async()=>'文字回答'})
  const m=make()
  m.saveVoice('v','给猫起名字','叫团子',now-2000,now+2000)
  await m.chat('text','喜欢这个名字',false,null,'手机')
  const rows=make().thread('接着聊')
  assert.deepEqual(rows.messages.map(m=>m.content),['给猫起名字','叫团子','喜欢这个名字','文字回答'])
  now+=86400000
  assert.match(JSON.stringify(make().thread('猫').earlier),/给猫起名字/)
})
test('未播完的回答只跟随当前交流，重复的语音和更正按同一个 id 合并',()=>{
  const row={id:'a',at:10,user:'讲个故事',reply:'开头',partial:true}
  const input={now:20,rows:[],live:[row],unheard:[{key:'a',at:10,user:row.user}]}
  assert.match(thread(input).messages.at(-1).content,/未播完/)
  input.rows.push({...row,reply:'更正',partial:false},{...row,id:'z',control:true,user:'执行结果'})
  assert.deepEqual(thread(input).messages.map(x=>x.content),['讲个故事','更正'])
})
test('近期风格只采信有效对话，失效后不留下额外档案',()=>{
  const rows=Array.from({length:5},(_,i)=>({user:'句子',reply:'回应',at:i}))
  assert.equal(interaction(rows,10).medianUserChars,2)
  assert.equal(interaction(rows,40*86400000),undefined)
})
test('后台反馈不能在说话或只听模式中抢话，忘记后不播旧结果',t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  let epoch=1
  const call={ready:true,seq:4,turn:{},listening:true},spoken=[]
  const q=feedbackQueue({call,phone:{},cloud:{},memory:{memoryEpoch:()=>epoch},play:(_,e)=>spoken.push(e.literal)})
  q.enqueue({literal:'旧反馈'})
  call.turn=null
  q.schedule()
  t.mock.timers.tick(1000)
  assert.equal(spoken.length,0)
  call.listening=false
  q.schedule()
  epoch++
  q.enqueue({literal:'新反馈'})
  call.turn={}
  t.mock.timers.tick(1000)
  assert.equal(spoken.length,0)
  call.turn=null
  q.schedule()
  t.mock.timers.tick(1000)
  assert.deepEqual(spoken,['新反馈'])
})
test('通话被打断后文字入口能接话，完成回执覆盖未播完片段，临时片段不进入长期记录',()=>{
  const dir=mkdtempSync(join(tmpdir(),'thread-'))
  let now=Date.now()
  const make=()=>conversation({dir,root:dir,clock:()=>now})
  const m=make()
  m.speaking({id:'s',at:now,user:'换个主角',answer:'换一只猫'},m.memoryEpoch())
  assert.match(m.thread('接着说').messages.at(-1).content,/未播完/)
  assert.equal(make().thread('接着说').messages.length,0)
  m.saveVoice('s','换个主角','换一只猫')
  assert.deepEqual(m.thread('接着说').messages.map(x=>x.content),['换个主角','换一只猫'])
  m.speaking({id:'t',at:now,user:'换个结尾',answer:'结尾'},m.memoryEpoch())
  now+=16*60000
  assert.equal(m.thread('接着说').messages.length,2)
})
