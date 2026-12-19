import '../scripts/test-env.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { STATE_DIR } from '../src/infrastructure/config.mjs'
import { conversation } from '../src/core/conversation.mjs'

const start=Date.parse('2026-12-15T11:00:00+08:00'), h=3600000
const dir=()=>fs.mkdtempSync(path.join(STATE_DIR,'life-'))
const proof='The blue light was scattered by dust in the nebula.'
const pick={n:1,topic:'星云的颜色',fact:'尘埃散射蓝光。',thought:'我想知道光的来路。',question:'不同方向会怎样？',evidence:proof,share:true}
const article=i=>[{source:'NASA',title:'Blue',url:'https://www.nasa.gov/blue/'+i,summary:proof}]
test('自述跨入口与重启，忙时暂缓分享，明确提醒仍送达，结束后恢复',async()=>{
  let now=start
  const folder=dir(), sent=[]
  const opts={dir:folder,gateFile:path.join(folder,'gate'),clock:()=>now,companionState:()=>({paused:false}),
    readPublic:()=>article(1),answer:()=> '好',parse:q=>{
      const d=JSON.parse(q)
      if (d.items) return pick
      if (d.exchanges) return {entries:[]}
      return {notes:[],life:d.messages[0].text==='我在开会'?
        [{kind:'availability',n:1,quote:'我在开会',quiet:true},{kind:'feeling',n:1,quote:'很焦虑'}]:
        [{kind:'availability',n:1,clear:true}]}
    }}
  const c=conversation(opts)
  c.saveVoice('v','我在开会','好')
  await c.reflect(now)
  await c.explore(now)
  const next=conversation(opts), send=(_,msg)=>sent.push(msg)
  assert.match(next.voiceTurn('好'),/availability/)
  assert.doesNotMatch(next.voiceTurn('好'),/很焦虑/)
  next.voiceReminder('r','2026-12-15 12:10','取包裹')
  now+=1.2*h
  await next.due(now,send)
  assert.match(sent[0],/取包裹/)
  now+=1.1*h
  await next.due(now,send)
  assert.equal(sent.length,1)
  await next.chat('m','会开完了')
  await next.reflect(now)
  assert.doesNotMatch(next.voiceTurn('好'),/availability/)
  now+=1.1*h
  await next.due(now,send)
  assert.match(sent[1],/NASA/)
})
test('跨月经历用原话关联，失效近况和忘记的来源不会回来',async()=>{
  let now=start
  const plan='想有一个可以陪我散步的伙伴', done='第一次戴着耳机和你沿河走完了'
  const opts={dir:dir(),clock:()=>now,answer:()=> '嗯',parse:q=>{
    const d=JSON.parse(q)
    if (d.messages) return {notes:[{n:1,quote:d.messages[0].text}],life:[{n:1,kind:'concern',quote:d.messages[0].text}]}
    return {entries:[{n:1,thought:'记下此刻',kind:'关系',theme:'耳机散步',related:d.earlier.find(x=>x.quote===plan)?.n}]}
  }}
  const c=conversation(opts)
  await c.chat('a',plan)
  await c.reflect(now+=h)
  assert.match(c.voiceTurn('嗯'),/concern/)
  now+=90*24*h
  assert.doesNotMatch(c.voiceTurn('嗯'),/concern/)
  await c.chat('b',done)
  await c.reflect(now+=h)
  const next=conversation(opts)
  const result=next.voiceTurn('耳机散步')
  assert.ok(result.includes(plan) && result.includes(done))
  await next.chat('f','忘记 #1')
  assert.ok(!conversation(opts).voiceTurn('耳机散步').includes(plan))
})
test('真实阅读串联跨天问题，语音按日期回顾，静音不再注入',async()=>{
  let now=start, i=0
  const change='这次让我重新考虑了观察角度。'
  const opts={dir:dir(),clock:()=>now,companionState:()=>({paused:false}),readPublic:()=>article(++i),
    parse:q=>({...pick,parent:JSON.parse(q).previous[0]?.id,change})}
  const c=conversation(opts)
  await c.explore(now)
  now+=24*h
  await c.explore(now)
  const next=conversation(opts)
  assert.ok(next.voiceTurn('今天你做了什么').includes(change))
  assert.ok(!next.voiceTurn('昨天你做了什么').includes(change))
  assert.match(next.voiceTurn('昨天你做了什么'),/blue\/1/)
  await next.chat('m','不感兴趣 #1')
  assert.ok(!next.voiceTurn('你最近在研究什么').includes(change))
})

test('截断的情绪引用保留本人否定，过期不注入，虚构来源无效',async()=>{
  let now=start
  const c=conversation({dir:dir(),clock:()=>now,answer:()=> '好',parse:()=>({notes:[],life:[
    {n:1,kind:'feeling',quote:'焦虑'},{n:1,kind:'activity',quote:'去旅行'},
    {n:2,kind:'availability',quote:'忙碌',quiet:true}
  ]})})
  await c.chat('x','我并不焦虑。')
  await c.reflect(now)
  assert.match(c.voiceTurn('嗯'),/feeling[^\n]*我并不焦虑/)
  assert.doesNotMatch(c.voiceTurn('嗯'),/去旅行|availability/)
  now+=6*h
  assert.doesNotMatch(c.voiceTurn('嗯'),/feeling/)
})

test('通话耳机和日程仅影响普通关心，信号到期不沿用，日程标题不进入提示',async()=>{
  const folder=dir(),gateFile=path.join(folder,'gate')
  let now=start
  fs.writeFileSync(gateFile,JSON.stringify({watermarks:{calendar:{at:now,busy:[[now,now+h]],title:'机密日程'}}}))
  const m=conversation({dir:folder,gateFile,clock:()=>now})
  m.sample(now)
  m.route('headset')
  assert.match(m.voiceTurn(),/耳机/)
  assert.match(m.voiceTurn(),/日历/)
  assert.doesNotMatch(m.voiceTurn(),/机密日程/)
  assert.match(m.lifeView().rows[0].text,/暂缓/)
  m.route(null)
  now+=21*60000
  assert.doesNotMatch(m.lifeView().rows[0].text,/日历|耳机|暂缓/)
})
