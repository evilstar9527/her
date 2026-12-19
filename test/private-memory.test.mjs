import '../scripts/test-env.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { STATE_DIR } from '../src/infrastructure/config.mjs'
import { conversation } from '../src/core/conversation.mjs'
import { localStamp } from '../src/infrastructure/util.mjs'
import { loadGateState } from '../src/life/initiative/state.mjs'

const start = Date.parse('2026-12-15T10:00:00+08:00')
const hour = 3600000
const quote = '明天上午去参加陶艺展'
const question = '陶艺展逛得怎么样？'
const dir = () => fs.mkdtempSync(path.join(STATE_DIR, 'private-'))
const later = start + 28 * hour
const plan = () => ({ notes: [{ n: 1, quote, at: localStamp(new Date(later)), question }] })
const answer = () => '好呀'

test('超出最近 16 轮且重启后仍能按话题想起原话，拒绝编造和无来源记录', async () => {
  const d = dir()
  const c = conversation({ dir: d, answer, clock: () => start, parse: () => ({ notes: [
    { n: 1, quote }, { n: 1, quote: '得了一等奖' }, { n: 5, quote: '编造' },
  ] }) })
  await c.chat('first', quote)
  await c.reflect(start)
  for (let i = 0; i < 20; i++) await c.chat('next'+i, '嗯')
  let system
  const next = conversation({ dir: d, answer: (_, o) => { system = o.system; return '好' } })
  await next.chat('later', '还记得陶艺展吗')
  assert.ok(system.includes(quote))
  assert.ok(!system.includes('得了一等奖'))
  assert.equal(fs.statSync(path.join(d, 'memory.json')).mode & 0o777, 0o600)
})

test('主动关心遵守安静、暂停、每日额度和重启去重，共享状态不含私人正文', async () => {
  const d = dir(), gateFile = path.join(d, 'gate.json')
  let paused = true
  const opts = { dir: d, answer, parse: plan, clock: () => start, gateFile, companionState: () => ({ paused }) }
  const c = conversation(opts), sent = []
  const send = (id, text) => sent.push(text)
  await c.chat('m', quote)
  await c.reflect(start)
  await c.due(later, send)
  paused = false
  await c.due(later + 10 * hour, send)
  assert.deepEqual(sent, [])
  await c.due(later + 20 * hour, send)
  await conversation(opts).due(later + 21 * hour, send)
  assert.deepEqual(sent, [question])
  assert.equal(loadGateState(gateFile).sent.length, 1)
  assert.ok(!fs.readFileSync(gateFile, 'utf8').includes('陶艺'))
})

test('新消息还未整理就不追问，得知取消后关掉相关关心', async () => {
  let result = plan()
  const c = conversation({ dir: dir(), answer, parse: q => JSON.parse(q).exchanges ? { entries: [] } : result, clock: () => start })
  await c.chat('first', quote)
  await c.reflect(start)
  await c.chat('second', '陶艺展取消了')
  await c.due(later, assert.fail)
  result = { closed: [1], notes: [] }
  await c.reflect(later)
  await c.due(later + hour, assert.fail)
})

test('明确记住和忘记立即生效，不从旧聊天再次注入', async () => {
  const d = dir()
  const c = conversation({ dir: d, answer })
  assert.match(await c.chat('1','记住，我喜欢桂花乌龙'), /记住/)
  assert.match(await c.chat('2','/memory'), /桂花乌龙/)
  await c.chat('3','忘记 #1')
  const c2 = conversation({ dir: d, answer: (_, o) => o.system.includes('桂花乌龙') ? '泄漏' : '好' })
  assert.doesNotMatch(await c2.chat('4','/memory'), /桂花乌龙/)
  assert.equal(await c2.chat('5', '喝什么'), '好')
})

test('每日只跟进一件，另一件过期后不补发，失败重试不占名额', async () => {
  const d = dir(), gateFile = path.join(d, 'gate.json')
  const c = conversation({ dir: d, answer, parse: () => plan(), clock: () => start, gateFile })
  await c.chat('first', quote)
  await c.reflect(start)
  await c.chat('second', quote + '之外还有活动')
  const file = path.join(d, 'memory.json')
  const data = JSON.parse(fs.readFileSync(file))
  data.notes.push({ ...data.notes[0], id: 2, quote: '另一件事' })
  fs.writeFileSync(file, JSON.stringify(data))
  const next = conversation({ dir: d, gateFile, parse: () => ({notes: []}) })
  await next.reflect(start)
  await next.due(later, () => { throw Error('offline') })
  assert.equal(loadGateState(gateFile).sent.length, 0)
  await next.due(later + hour, () => {})
  await next.due(later + 4*hour, assert.fail)
  await next.due(later + 25*hour, assert.fail)
  assert.equal(loadGateState(gateFile).sent.length, 1)
  assert.ok(!JSON.parse(fs.readFileSync(file)).notes.some(m => m.care))
})

test('整理期间的忘记优先，旧模型结果不会把记忆写回来', async () => {
  let finish
  const c = conversation({ dir: dir(), answer, parse: () => new Promise(resolve => { finish = resolve }) })
  await c.chat('1', '记住我喜欢陶艺')
  await c.chat('2', quote)
  const task = c.reflect(start)
  await c.chat('3', '忘记 #1')
  finish(plan())
  await task
  assert.doesNotMatch(await c.chat('4', '/memory'), /陶艺/)
})
