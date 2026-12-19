import '../scripts/test-env.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { STATE_DIR } from '../src/infrastructure/config.mjs'
import { conversation } from '../src/core/conversation.mjs'

const start = Date.parse('2026-12-15T23:52:00+08:00')
const min = 60000
const quote = '周六去做第一只陶杯'
const thought = '我想记下他对第一只杯子的期待。'
const entry = { n: 1, thought }
function setup() {
  const dir = fs.mkdtempSync(path.join(STATE_DIR, 'timeline-'))
  let now = start, system = ''
  const reviews = []
  const opts = { dir, clock: () => now,
    answer: (_, o) => { system = o.system; return '你想做什么颜色？' },
    parse: q => {
      const data = JSON.parse(q)
      if (data.messages) return { notes: [{ n: 1, quote }] }
      reviews.push(data)
      return { entries: [entry, { n: 999, thought: '虚构经历' }] }
    } }
  return { opts, reviews, advance: n => { now += n * min }, system: () => system,
    open: () => conversation(opts), review: c => c.reflect(now) }
}

test('午夜分日、跨天续聊，日记有双方原文，查询不写回日记，重启不重复', async () => {
  const s = setup(), c = s.open()
  await c.chat('a', quote)
  await s.review(c)
  assert.equal(s.reviews.length, 0)
  s.advance(10)
  await c.chat('b', '想做蓝色')
  await s.review(c)
  assert.equal(s.reviews.length, 1)
  assert.ok(!JSON.stringify(s.reviews[0]).includes('蓝色'))
  const next = s.open()
  const page = await next.chat('c', '昨天的日记')
  for (const text of [quote, '你想做什么颜色', thought, '2026-12-15']) assert.ok(page.includes(text), text)
  assert.doesNotMatch(page, /虚构经历|蓝色/)
  await next.chat('d', '我们接着聊吧')
  assert.ok(s.system().includes(thought))
  assert.match(s.system(), /2026-12-16 00:02/)
  await s.review(next)
  assert.equal(s.reviews.length, 1)
  s.advance(40)
  await s.review(next)
  assert.equal(s.reviews.length, 2)
  assert.ok(!JSON.stringify(s.reviews[1]).includes('昨天的日记'))
  await s.review(s.open())
  assert.equal(s.reviews.length, 2)
})

test('休眠多天只补有对话的日子，遗忘后时间线和提示都不带回旧内容', async () => {
  const s = setup(), c = s.open()
  await c.chat('a', quote)
  s.advance(3 * 1440)
  await s.review(c)
  assert.ok((await c.chat('b','你的时间线')).includes(thought))
  assert.doesNotMatch(await c.chat('c','昨天的日记'), /陶杯|期待/)
  await c.chat('d','忘记 #1')
  const next = s.open()
  await s.review(next)
  assert.doesNotMatch(await next.chat('e','/timeline 2026-12-15'), /陶杯|期待/)
  await next.chat('f','上次说到哪儿')
  assert.doesNotMatch(s.system(), /陶杯|期待/)
})

test('旧版记忆已经整理过的对话能补日记，整理失败不丢游标', async () => {
  const s = setup(), c = s.open()
  await c.chat('a',quote)
  await s.review(c)
  s.advance(35)
  const bad = conversation({ ...s.opts, parse: () => { throw Error('offline') } })
  await assert.rejects(s.review(bad))
  const next = s.open()
  await s.review(next)
  assert.equal(s.reviews.length, 1)
  assert.ok((await next.chat('b','/timeline')).includes(thought))
})

test('纪念册可即时收藏，自动整理后不重复，隔月能按话题召回原对话', async () => {
  const s = setup()
  let system
  const opts = { ...s.opts, parse: q => JSON.parse(q).messages ? { notes: [] } : { entries: [entry] },
    answer: (_, o) => { system = o.system; return '好' } }
  const c = conversation(opts)
  await c.chat('1', '第一次坐热气球看日出')
  await c.chat('2', '记下这一刻')
  assert.match(await c.chat('3', '我们的纪念册'), /热气球/)
  for (let i=0; i<5; i++) {
    s.advance(1440)
    await s.review(c)
    for (let j=0; j<4; j++) await c.chat('other-'+i+'-'+j, '今晚听唱片')
  }
  s.advance(30*1440)
  await s.review(c)
  const next = conversation(opts)
  assert.equal((await next.chat('4','/timeline 2026-12-15')).match(/热气球/g)?.length, 1)
  await next.chat('5','还记得热气球吗')
  assert.ok(system.includes('第一次坐热气球看日出'))
})

test('只有成功发送的提醒进入时间线，和普通聊天分开显示', async () => {
  const s = setup()
  const c = conversation({ ...s.opts, parse: q => q.includes('exchanges') ? { entries: [] } :
    { at: '2026-12-16 00:15', title: '收衣服' } })
  await c.chat('a','过一会儿提醒我收衣服')
  s.advance(30)
  await assert.rejects(c.due(s.opts.clock(), () => { throw Error('offline') }))
  assert.doesNotMatch(await c.chat('b','今天的日记'), /发出提醒/)
  await c.due(s.opts.clock(), () => {})
  s.advance(40)
  await s.review(c) // 补昨天的提醒请求
  await s.review(c) // 今天实际发出的提醒
  assert.match(await c.chat('c','今天的日记'), /发出提醒[\s\S]+收衣服/)
})
