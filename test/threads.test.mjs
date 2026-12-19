import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {STATE_DIR} from '../src/infrastructure/config.mjs'
import {localStamp} from '../src/infrastructure/util.mjs'
import {conversation} from '../src/core/conversation.mjs'
import {lifeCap} from '../src/core/runtime.mjs'

const start=Date.parse('2026-12-15T10:00:00+08:00'), hour=3600000
const plan='我计划去学蓝晒摄影'
const idea='我在想蓝晒的颜色是怎么留下来的。'
const question='应该先看看光照时间的影响吗？'
function setup(){
  const dir=fs.mkdtempSync(path.join(STATE_DIR,'threads-'))
  let now=start,paused=false
  const calls=[]
  const opts={dir,root:dir,clock:()=>now,gateFile:path.join(dir,'gate.json'),
    companionState:()=>({paused}),readPublic:async()=>[],answer:async()=>'好呀',
    parse:async q=>{
      const data=JSON.parse(q)
      if(data.material){calls.push(data);return {sources:[1],idea,question}}
      if(data.exchanges)return {entries:[{n:1,theme:'古典印相',thought:'蓝色从何而来'}]}
      if(data.messages){
        const text=data.messages[0].text
        if(text==='这件事完成了')return {notes:[],closed:[1]}
        return {notes:[{n:1,quote:text,kind:'goal'}]}
      }
      return {}
    }}
  return {opts,open:()=>conversation(opts),calls,now:opts.clock,advance:h=>{now+=h*hour},pause:b=>{paused=b}}
}
test('空闲才思考，重启去重，无新对话也可接着想，通话按需引用，遗忘失效',async()=>{
  const s=setup(),m=s.open()
  await m.chat('a',plan)
  await m.reflect(s.now())
  await m.think(s.now())
  s.advance(1)
  s.pause(true)
  m.route('headset')
  await m.think(s.now())
  assert.equal(s.calls.length,0)
  m.route(null)
  const cap=lifeCap(m)
  cap.onHeartbeat(s.now())
  await Promise.all(cap.inflight())
  cap.onShutdown()
  assert.equal(s.calls.length,1) // pausing messages still permits idle thought
  s.pause(false)
  const next=s.open()
  await next.think(s.now())
  assert.equal(s.calls.length,1)
  assert.equal(next.needsRecall('你最近在想些什么'),true)
  assert.ok(next.voiceTurn('你最近在想些什么').includes(idea))
  assert.ok(!next.voiceTurn('你好').includes(idea))
  assert.ok(!next.voiceTurn('昨天你做了什么').includes(idea))
  s.advance(7)
  await next.think(s.now())
  assert.equal(s.calls[1].previous,question)
  assert.equal(next.lifeView().rows.filter(x=>x.group==='Companion 的思考').length,1)
  await next.chat('b','忘记 #1')
  assert.ok(!s.open().voiceTurn('你在想什么').includes(idea))
  assert.equal(s.open().agenda().length,0)
})
test('跨月按主题找本人原话，明确纠正后旧来源不再进入对话检索',async()=>{
  const s=setup(),m=s.open()
  m.saveVoice('a',plan,'好',s.now())
  s.advance(1)
  await m.reflect(s.now())
  s.advance(24*70)
  const next=s.open()
  assert.ok(next.voiceTurn('古典印相怎么样了').includes(plan))
  assert.ok(next.needsRecall('古典印相怎么样了'))
  assert.ok(!next.voiceTurn('今天聊了什么').includes(plan))
  const row=next.lifeView().rows.find(x=>x.token)
  assert.equal(next.editNote({action:'correct',id:row.id,text:'我想学陶艺',token:row.token}),200)
  assert.ok(!(await s.open().voiceRecall('古典印相')).includes(plan))
})
test('个人目标、待提醒、工作及手机任务实时汇总，结束后从清单移出',async()=>{
  const s=setup(),m=s.open()
  await m.chat('a',plan)
  await m.reflect(s.now())
  m.voiceReminder('r',localStamp(s.now()+2*hour),'拿快递')
  m.bindTasks({snapshot:()=>[{active:true,status:'核查中'},{active:false,status:'已完成'}]})
  m.bindPhone(()=>({active:[{app:'音乐',status:'正在处理'}],recent:[]}))
  const reply=await m.chat('q','我的待办')
  for(const part of [plan,'拿快递','核查中','音乐'])assert.ok(reply.includes(part))
  assert.ok(!reply.includes('已完成'))
  assert.ok((await m.voiceRecall('还有哪些事情没完成')).includes('核查中'))
  await m.chat('b','这件事完成了')
  await m.reflect(s.now())
  assert.ok(!s.open().agenda().some(x=>x.text===plan))
})
test('不收无来源、过期或聊天期间晚到的思考，也不派发操作',async()=>{
  for(const reason of ['stale','invalid','chat']){
    const s=setup()
    let resolve
    s.opts.parse=()=>new Promise(done=>{resolve=done})
    const m=s.open()
    await m.chat('a','记住，'+plan)
    s.advance(1)
    const task=m.think(s.now())
    if(reason==='stale')await m.chat('b','忘记 #1')
    if(reason==='chat')m.saveVoice('c','聊聊别的','好',s.now())
    resolve({idea,question,sources:[reason==='invalid'?99:1]})
    await task
    assert.ok(!m.lifeView().rows.some(x=>x.group==='Companion 的思考'))
  }
})

test('思考影响下一次本地阅读排序，私人原话和问题不外传',async()=>{
  const s=setup(),base=s.opts.parse
  let reading
  s.opts.readPublic=async()=>Array.from({length:7},(_,i)=>({
    source:'NASA',title:i===6?'cyanotype':'other',summary:'A sufficiently long summary for an interesting story.',url:'https://example.org/'+i
  }))
  s.opts.parse=async q=>{
    const data=JSON.parse(q)
    if(data.material)return {sources:[1],idea,question,keywords:['cyanotype','invalid url']}
    if(data.items){reading=data;return {}}
    return base(q)
  }
  const m=s.open()
  await m.chat('a','记住，'+plan)
  s.advance(1)
  await m.think(s.now())
  s.advance(24)
  await s.open().explore(s.now())
  assert.equal(reading.items[0].title,'cyanotype')
  assert.ok(!JSON.stringify(reading).includes(plan))
  assert.ok(!JSON.stringify(reading).includes(question))
})
test('先前的自动记忆被纠正后，跨重启检索不复活旧说法',async()=>{
  const s=setup(),first='我喜欢在海边露营',second='我改主意了，我更喜欢山里露营'
  s.opts.parse=async q=>{
    const data=JSON.parse(q)
    if(data.messages)return data.messages[0].text===first?
      {notes:[{n:1,quote:first}]}:{notes:[{n:1,quote:second}],replaced:[1]}
    return {entries:[]}
  }
  const m=s.open()
  await m.chat('old',first)
  await m.reflect(s.now())
  s.advance(1)
  await m.chat('new',second)
  await m.reflect(s.now())
  const c=s.open()
  assert.ok(!(await c.voiceRecall('露营')).includes(first))
  assert.ok(!c.voiceTurn('露营').includes(first))
  assert.ok(c.voiceTurn('露营').includes(second))
})

test('未完成事项可以自然追问，否定和引用不能变成承诺',async()=>{
  const s=setup(),m=s.open()
  assert.ok(m.needsRecall('我最近有什么事情还没处理完'))
  await m.chat('n','我不想去学蓝晒摄影')
  await m.reflect(s.now())
  assert.deepEqual(m.agenda(),[])
})
