import '../scripts/test-env.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { STATE_DIR } from '../src/infrastructure/config.mjs'
import { conversation } from '../src/core/conversation.mjs'
import { readFeed, sources } from '../src/life/curiosity.mjs'
import { loadGateState } from '../src/life/initiative/state.mjs'

const start = Date.parse('2026-12-15T13:00:00+08:00')
const day = 86400000
const root = () => fs.mkdtempSync(path.join(STATE_DIR, 'explore-'))
const link = 'https://www.nasa.gov/image-detail/blue/'
const proof = 'The blue light was scattered by dust in the nebula.'
const item = url => '<item><title>Blue &amp; Gold</title><link>'+url+'</link><description><![CDATA[<p>'+proof+'</p>]]></description></item>'
const pick = { n:1, topic:'光和颜色', question:'还有哪些颜色取决于观察角度？', evidence:proof,
  fact:'星云里的尘埃散射了蓝光。', thought:'我喜欢这个细节，光走过的路也能留下颜色。', share:true }
function fixture() {
  const dir=root(), gateFile=path.join(dir,'gate.json')
  let decision=pick, paused=false, calls=0
  const opts = {dir,gateFile,clock:()=>start, companionState:()=>({paused}),
    answer:()=> '私聊不可出现', parse:q=>{
      if (JSON.parse(q).messages) return { notes:[] }
      assert.ok(!q.includes('私聊不可出现'))
      return decision
    },
    readPublic:async()=>{calls++;return readFeed(sources[0],item(link))} }
  return { open:()=>conversation(opts), opts, choose:x=>{decision=x},pause:b=>{paused=b},calls:()=>calls }
}

test('只接收固定来源的 HTTPS 文章，提取摘要和真实链接',()=>{
  const data=readFeed(sources[0],[link,'https://www.nasa.gov.other.org/a','http://www.nasa.gov/b','https://example.com'].map(item).join(''))
  assert.equal(data.length,1)
  assert.equal(data[0].summary,proof)
  assert.equal(data[0].title,'Blue & Gold')
})
test('发现有来源，可跨重启分享一次，不进工作状态，已发过的来源不重选', async()=>{
  const f=fixture(),c=f.open(),sent=[]
  await c.chat('p','私聊不可出现')
  await c.reflect(start)
  await c.explore(start)
  await f.open().explore(start+3600000)
  assert.equal(f.calls(),1)
  const send=(id,text)=>sent.push(text)
  await f.open().due(start+7200000,send)
  await f.open().due(start+day,send)
  assert.equal(sent.length,1)
  assert.ok(sent[0].includes(link))
  assert.ok(sent[0].includes(pick.thought))
  assert.ok(!JSON.stringify(loadGateState(f.opts.gateFile)).includes('星云'))
  await f.open().explore(start+day)
  assert.equal((await f.open().chat('q','你的兴趣')).split(pick.topic).length,2)
})
test('没有出处或未选中不分享，安静时段、暂停探索不调用网络',async()=>{
  const f=fixture(),c=f.open()
  await c.explore(start+12*3600000)
  await c.chat('m','暂停探索')
  await c.explore(start)
  assert.equal(f.calls(),0)
  await c.chat('n','恢复探索')
  f.choose({...pick,evidence:'fabricated evidence'})
  await c.explore(start+day)
  await c.due(start+day,assert.fail)
  f.choose({})
  await c.explore(start+day*2)
  await c.due(start+day*2,assert.fail)
  assert.equal(f.calls(),2)
})
test('个人暂停、安静时间和不感兴趣拦住待分享内容',async()=>{
  const f=fixture(),c=f.open()
  await c.explore(start)
  f.pause(true)
  await c.due(start,assert.fail)
  f.pause(false)
  await c.due(start+12*3600000,assert.fail)
  await c.chat('no','不感兴趣 #1')
  await f.open().due(start+day,assert.fail)
})

test('读过的发现不额外推送，连续两天不连发，反馈可引导后续探索',async()=>{
  const f=fixture(),sent=[],previous=[]
  let index=0
  const c=conversation({...f.opts,readPublic:async()=>readFeed(sources[0],item(link+(++index)+'/')),
    parse:q=>{previous.push(JSON.parse(q).previous);return pick}})
  const send=(id,text)=>sent.push(text)
  await c.explore(start)
  await c.due(start,send)
  assert.equal(sent.length,1)
  assert.match(await c.chat('reply','多聊这个'),/留意/)
  await c.explore(start+day)
  assert.equal(previous[1][0].feedback,'prefer')
  await c.due(start+day,send)
  assert.equal(sent.length,1)
  await c.explore(start+day*2)
  assert.ok((await c.chat('show','看看发现 #3')).includes(pick.thought))
  await c.due(start+day*2,send)
  assert.equal(sent.length,1)
  await c.explore(start+day*3)
  await c.due(start+day*3,send)
  assert.equal(sent.length,2)
  await c.chat('stop','不感兴趣')
  await c.explore(start+day*4)
  assert.equal(previous[4][0].feedback,'mute')
  assert.doesNotMatch(await c.chat('view','你的兴趣'),/#5/)
})

test('检查期间暂停，晚到结果不入库；订阅失败延迟重试', async()=>{
  const f=fixture()
  let finish
  const c=conversation({...f.opts,readPublic:()=>new Promise(r=>{finish=r})})
  const work=c.explore(start)
  await c.chat('pause','暂停探索')
  finish(readFeed(sources[0],item(link)))
  await work
  assert.doesNotMatch(await c.chat('check','你的兴趣'),/光和颜色/)
  await c.chat('resume','恢复探索')
  const offline=conversation({...f.opts,readPublic:()=>{throw Error('offline')}})
  await assert.rejects(offline.explore(start+day))
  await f.open().explore(start+day+3600000)
  assert.equal(f.calls(),0)
  await f.open().explore(start+day+4*3600000)
  assert.equal(f.calls(),1)
})

test('个人跟进优先，探索不会占走有约定那天的关心名额',async()=>{
  const f=fixture()
  const c=conversation({...f.opts,parse:q=>JSON.parse(q).messages ?
    {notes:[{n:1,quote:'下午有一堂陶艺课',at:'2026-12-15 17:30',question:'陶艺课怎么样？'}]}:pick})
  await c.chat('art','下午有一堂陶艺课')
  await c.reflect(start)
  await c.explore(start)
  await c.due(start+2*3600000,assert.fail)
  const sent=[]
  await c.due(start+5*3600000,(_,s)=>sent.push(s))
  assert.deepEqual(sent,['陶艺课怎么样？'])
})

test('跨日问题需要不同原文和明确关联才能推进，静音立即生效',async()=>{
  const f=fixture()
  await f.open().explore(start)
  assert.match(f.open().voiceContext(),/下一次阅读/)
  f.opts.readPublic=async()=>readFeed(sources[0],item(link+'2'))
  f.choose({...pick,parent:1,change:'另一份摘要提到了同一件事。'})
  await f.open().explore(start+day)
  assert.match(f.open().voiceContext(),/已跟进 1 天/)
  const evidence='The angle also changes the color of scattered light.'
  f.opts.readPublic=async()=>readFeed(sources[0],item(link+'3').replace(proof,evidence))
  f.choose({...pick,parent:1,evidence,change:'新的线索是角度会改变散射的颜色。'})
  await f.open().explore(start+day*2)
  assert.ok(f.open().lifeView().rows.some(r=>r.text.includes('已找到后续线索')))
  await f.open().chat('mute','不感兴趣 #3')
  assert.doesNotMatch(f.open().voiceContext(),/下一次阅读/)
})
