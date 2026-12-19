import '../scripts/test-env.mjs' // 必须第一个：隔离 HER_HOME / HER_BRAIN
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { poller } from '../src/channels/feishu/caps/poller.mjs'
import { restartCap } from '../src/channels/feishu/caps/small.mjs'

const tick = () => new Promise((r) => setImmediate(r))
const fakeD = (o = {}) => ({ stopping: false, now: () => 1000, busy: () => false, ...o })

test('caps/poller：同一时间只跑一轮；唤醒立即拉；到间隔才定期拉；失败记 last.error 并回调', async () => {
  let n = 0, release
  const errs = []
  const p = poller(fakeD(), { name: 'x', everyMs: 60000, fn: () => { n++; return new Promise((r) => { release = r }) }, onError: (e, why) => errs.push(why) })
  const a = p.poll('startup')
  assert.equal(p.poll('again'), a) // 还在跑：返回同一轮
  await tick()
  release({ ok: 1 })
  await a
  assert.deepEqual(p.last, { at: 1000, reason: 'startup', result: { ok: 1 } })
  p.onHeartbeat(30000, { wake: false }) // 不到间隔
  assert.equal(n, 1)
  p.onHeartbeat(30000, { wake: true }) // 唤醒
  assert.equal(n, 1) // fn 在下一个微任务里才调
  await tick()
  assert.equal(n, 2)
  release(); await p.running
  const q = poller(fakeD(), { name: 'y', everyMs: 1, fn: () => { throw new Error('boom') }, onError: (e, why) => errs.push(`${why}:${e.message}`) })
  await q.poll('periodic')
  assert.equal(q.last.error, 'boom')
  assert.deepEqual(errs, ['periodic:boom'])
  assert.equal(poller(fakeD({ stopping: true }), { name: 'z', everyMs: 1, fn: () => n++, onError() {} }).poll('x'), null) // 退出中不拉
})

test('caps/restart：没有标记 / 忙 → 不重启；空闲且有标记 → 重启一次并删标记', async () => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const flag = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'her-caps-')), 'restart-pending.json')
  let busy = true, n = 0
  const r = restartCap(fakeD({ busy: () => busy }), { flag, restartFn: () => n++ })
  assert.equal(r.check(), false)
  fs.writeFileSync(flag, '{}')
  assert.equal(r.check(), false) // 忙
  busy = false
  assert.equal(r.check(), true)
  assert.equal(fs.existsSync(flag), false)
  assert.equal(r.check(), false)
  assert.equal(n, 1)
  assert.equal(restartCap(fakeD(), { flag: null, restartFn: () => {} }), null) // 没配就不挂
})
