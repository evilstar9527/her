import '../scripts/test-env.mjs' // 必须第一个：隔离 HER_HOME / HER_BRAIN
// 稳健性（2026-12-14 事故）：任务锁按任务分、墙钟超时（睡眠也计时）、断网快速失败、日志限流
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { tick, runJob, dueJobs } from '../src/infrastructure/scheduler/scheduler.mjs'
import * as state from '../src/infrastructure/scheduler/state.mjs'
import { run, logThrottled, errorKind } from '../src/infrastructure/util.mjs'
import { online, assertOnline, clearNetCache, NetworkError, originOf } from '../src/infrastructure/net.mjs'
import { noteFailure, canRetry, exhausted, nextRetryAt, GIVE_UP_MS } from '../src/infrastructure/retry.mjs'
import { ask } from '../src/infrastructure/models/llm.mjs'
import { sweepHandoffs } from '../src/infrastructure/terminal/handoff.mjs'
import { runClaude } from '../src/tools/work/runner.mjs'
import { LOG_DIR } from '../src/infrastructure/config.mjs'
import { localDate } from '../src/infrastructure/util.mjs'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'her-robust-'))
const alive = (pid) => { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const resetState = () => { try { fs.rmSync(state.STATE_FILE) } catch {} ; try { fs.rmSync(state.LOCKS_DIR, { recursive: true }) } catch {} }

// ---------------- 任务锁按任务分 ----------------
test('长任务（distill）卡在前一个 tick 里时，后一个 tick 照样跑到点的任务；卡住的那个被跳过、不重复跑', async () => {
  resetState()
  let releaseSlow
  const calls = []
  const registry = {
    slow: async () => ({ run: async (ctx) => { calls.push(`slow ${ctx.date}`); await new Promise((r) => { releaseSlow = r }); return { summary: 'slow 完成' } } }),
    fast: async () => ({ run: async (ctx) => { calls.push(`fast ${ctx.date}`); return { summary: 'fast 完成' } } }),
  }
  const sent = []
  const send = async (...a) => { sent.push(a); return ['om_x'] }
  // 周日 22:33：只有 slow 到点，它挂住（模拟睡眠中的 LLM 调用）
  const a = tick({ now: new Date('2026-12-13T22:33:00+08:00'), jobsCfg: { slow: { at: '22:00' }, fast: { at: '09:00', weekends: false } }, registry, send })
  await wait(50)
  assert.deepEqual(calls, ['slow 2026-12-13'])
  // 周一 09:00：slow 还没结束（锁还在），fast 到点照常跑；slow 不会被第二个 tick 再起一次
  await tick({ now: new Date('2026-12-14T09:00:00+08:00'), jobsCfg: { slow: { at: '22:00' }, fast: { at: '09:00', weekends: false } }, registry, send })
  assert.deepEqual(calls, ['slow 2026-12-13', 'fast 2026-12-14'])
  assert.equal(state.load().jobs.fast.lastSuccessDate, '2026-12-14')
  // 手动 her run slow：锁被占着，直接报"正在运行"
  await assert.rejects(runJob('slow', { registry, send }), /slow 正在运行/)
  releaseSlow()
  await a
  assert.equal(state.load().jobs.slow.lastSuccessDate, '2026-12-13')
  assert.equal(state.load().jobs.fast.lastSuccessDate, '2026-12-14') // 两个进程各写各的字段，谁也没覆盖谁
  assert.deepEqual(fs.readdirSync(state.LOCKS_DIR), []) // 锁都放了
  assert.equal(sent.length, 0)
})

test('拿到锁后按最新状态复核：别的 tick 刚跑完的任务不再跑第二遍', async () => {
  resetState()
  let n = 0
  const registry = { job: async () => ({ run: async () => { n++; return { summary: 'ok' } } }) }
  const cfg = { job: { at: '09:00' } }
  const now = new Date('2026-12-14T09:00:00+08:00')
  await Promise.all([tick({ now, jobsCfg: cfg, registry, send: async () => [] }), tick({ now, jobsCfg: cfg, registry, send: async () => [] })])
  assert.equal(n, 1)
})

test('断网（NetworkError）不算任务失败：不记次数、不发失败卡片', async () => {
  resetState()
  const sent = []
  const registry = {
    net: async () => ({ run: async () => { throw new NetworkError('网络不可用（解析不到 api.anthropic.com）') } }),
    bad: async () => ({ run: async () => { throw new Error('真的坏了') } }),
  }
  await tick({ now: new Date('2026-12-14T10:00:00+08:00'), jobsCfg: { net: { at: '09:00' }, bad: { at: '09:30' } }, registry, send: async (...a) => { sent.push(a[0]); return [] } })
  const st = state.load()
  assert.equal(st.jobs.net?.attempts, undefined)
  assert.equal(st.jobs.bad.attempts.count, 1)
  assert.deepEqual(sent, ['her：bad 失败'])
})

test('失败重试按时间：第二次起只记日志，下一次重试落到 48 小时之后就放弃并发卡片', async () => {
  resetState()
  const sent = []
  const registry = { bad: async () => ({ run: async () => { throw new Error('真的坏了') } }) }
  const date = localDate()
  const t0 = Date.now() - 47.5 * 3600000
  state.update((st) => { st.jobs.bad = { attempts: { date, since: t0, count: 1, lastAt: t0 } } })
  await tick({ now: new Date(), jobsCfg: { bad: { at: '00:00' } }, registry, send: async (...a) => { sent.push(a[0]); return [] } })
  assert.equal(state.load().jobs.bad.attempts.count, 2)
  assert.deepEqual(sent, ['her：bad 连续失败 48 小时，已放弃'])
  assert.deepEqual(dueJobs(new Date(Date.now() + 86400000 / 2), state.load(), { bad: { at: '00:00' } }, registry).filter((j) => j.date === date), [])
  state.update((st) => { st.jobs.bad.attempts = { date, since: Date.now() - 3600000, count: 2, lastAt: Date.now() - 3600000 } })
  await tick({ now: new Date(), jobsCfg: { bad: { at: '00:00' } }, registry, send: async (...a) => { sent.push(a[0]); return [] } })
  assert.equal(state.load().jobs.bad.attempts.count, 3)
  assert.equal(sent.length, 1) // 中间的失败不发卡片
  await tick({ now: new Date(), jobsCfg: { bad: { at: '00:00' } }, registry, send: async (...a) => { sent.push(a[0]); return [] } })
  assert.equal(state.load().jobs.bad.attempts.count, 3) // 退避中（100 分钟）不跑
})

test('state.update 带短锁：锁被占着时等它放开再写；等太久抛错', () => {
  const file = path.join(tmp(), 'state.json')
  state.update((st) => { st.jobs.a = { x: 1 } }, file)
  const release = state.acquireLock(`${file}.lock`)
  assert.throws(() => state.withLockSync(`${file}.lock`, () => 1, { waitMs: 100 }), /超时/)
  release()
  state.update((st) => { st.jobs.b = { y: 2 } }, file)
  assert.deepEqual(state.load(file).jobs, { a: { x: 1 }, b: { y: 2 } })
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['state.json'])
})

// ---------------- 墙钟超时 ----------------
test('run 的墙钟看门狗：时钟跳过超时（模拟睡眠醒来）就终止，连同子孙进程一起，不留孤儿', async () => {
  const dir = tmp()
  const pidFile = path.join(dir, 'grandchild.pid')
  const script = `const { spawn } = require('child_process'); const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(g.pid)); setInterval(() => {}, 1000)`
  let fake = Date.now()
  const clock = () => fake
  const t0 = Date.now()
  const p = run(process.execPath, ['-e', script], { timeout: 60 * 60000, group: true, clock, watchMs: 30, graceMs: 200 })
  for (let i = 0; i < 100 && !fs.existsSync(pidFile); i++) await wait(20)
  const gpid = Number(fs.readFileSync(pidFile, 'utf8'))
  assert.ok(alive(gpid))
  fake += 2 * 60 * 60000 // 合盖 2 小时：单调时钟没走，墙钟走了
  const e = await p.catch((x) => x)
  assert.equal(e.killed, true)
  assert.equal(e.code, 'TIMEOUT')
  assert.equal(e.suspended, true)
  assert.match(e.message, /超时/)
  assert.ok(Date.now() - t0 < 5000) // 不用等 1 小时的定时器
  for (let i = 0; i < 50 && alive(gpid); i++) await wait(20)
  assert.equal(alive(gpid), false)
})

test('runClaude（飞书私聊）的 maxMs 也按墙钟：醒来发现超过就以 timeout 终止', async () => {
  const dir = tmp()
  const bin = path.join(dir, 'slow-claude.mjs')
  fs.writeFileSync(bin, "process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1', mcp_servers: [] }) + '\\n'); setInterval(() => {}, 1000)\n")
  let fake = Date.now()
  const h = runClaude({ prompt: 'x', bin, cwd: dir, env: { ...process.env }, maxMs: 60 * 60000, clock: () => fake, watchMs: 30 })
  await wait(200)
  fake += 3 * 60 * 60000
  const res = await h.promise
  assert.equal(res.stopReason, 'timeout')
})

// ---------------- 断网快速失败 ----------------
test('online：HTTPS HEAD 拿到任何响应（含 4xx/5xx）= 通；超时 / 连接 / TLS 错误 = 不通；结果缓存；IP / localhost 不查', async () => {
  clearNetCache()
  let calls = 0
  const seen = []
  const bad = async (url, init) => { calls++; seen.push([url, init.method]); throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }) }
  assert.equal(await online('https://api.example.test/v1/messages', { fetchFn: bad }), false)
  assert.equal(await online('api.example.test', { fetchFn: bad }), false)
  assert.equal(calls, 1) // 同一个 origin 30 秒内复用
  assert.deepEqual(seen, [['https://api.example.test', 'HEAD']])
  // Clash TUN：TCP 握手在本机就成功了，但 TLS / HTTP 一直没回 → 超时 = 不通
  const hang = (url, init) => new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(init.signal.reason)))
  assert.equal(await online('https://slow.example.test', { fetchFn: hang, timeoutMs: 30 }), false)
  assert.equal(await online('https://e404.example.test', { fetchFn: async () => new Response(null, { status: 404 }) }), true)
  assert.equal(await online('https://e502.example.test', { fetchFn: async () => new Response('bad gateway', { status: 502 }) }), true)
  assert.equal(await online('http://127.0.0.1:8080', { fetchFn: bad }), true)
  assert.equal(await online('http://localhost:3000', { fetchFn: bad }), true)
  assert.equal(originOf('chatgpt.com'), 'https://chatgpt.com')
  await assert.rejects(assertOnline('https://api.example.test', { fetchFn: bad }), (e) => e.network && e instanceof NetworkError && /连不上 https:\/\/api\.example\.test/.test(e.message))
})

test('retry：退避逐次加倍、有上限；第一次失败起 48 小时放弃；旧格式（只有次数）不算放弃', () => {
  const o = { baseMs: 60000, maxMs: 3600000 }
  let f = noteFailure(null, 0)
  assert.deepEqual(f, { since: 0, count: 1, lastAt: 0 })
  assert.equal(canRetry(f, 59999, o), false)
  assert.equal(canRetry(f, 60000, o), true)
  f = noteFailure(f, 60000)
  assert.equal(nextRetryAt(f, o), 180000)
  f = { since: 0, count: 20, lastAt: GIVE_UP_MS - 1800000 }
  assert.equal(nextRetryAt(f, o), GIVE_UP_MS + 1800000) // 封顶 1 小时
  assert.equal(exhausted(f, o), true)
  assert.equal(canRetry(f, GIVE_UP_MS * 2, o), false)
  assert.equal(canRetry(null, 0, o), true)
  assert.equal(canRetry({ count: 5 }, 0, o), true)
})

test('llm.ask：断网时不起 claude、不重试，直接抛 NetworkError', async () => {
  clearNetCache()
  let checks = 0
  const bad = async () => { throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }) }
  const t0 = Date.now()
  await assert.rejects(ask('hi', { tries: 3, checkNet: () => { checks++; return assertOnline('https://api.offline.test', { fetchFn: bad }) } }), (e) => e.network === true && /网络不可用/.test(e.message))
  assert.equal(checks, 1)
  assert.ok(Date.now() - t0 < 1000)
})

function codexFixture(n) {
  const root = tmp()
  const dir = path.join(root, '2026', '12', '13')
  fs.mkdirSync(dir, { recursive: true })
  for (let i = 0; i < n; i++) {
    const sid = `0000000${i}-0000-0000-0000-000000000000`
    fs.writeFileSync(path.join(dir, `rollout-2026-12-13T10-00-00-${sid}.jsonl`), [
      { timestamp: '2026-12-13T02:00:00Z', type: 'session_meta', payload: { cwd: '/Users/x/proj' } },
      ...Array.from({ length: 3 }, (_, k) => [
        { timestamp: `2026-12-13T02:0${k}:00Z`, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `第 ${k} 个问题 ${'x'.repeat(200)}` }] } },
        { timestamp: `2026-12-13T02:0${k}:30Z`, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `回答 ${k}` }] } },
      ]).flat(),
    ].map((o) => JSON.stringify(o)).join('\n') + '\n')
  }
  return root
}

const SWEEP_NOW = Date.parse('2026-12-13T14:00:00+08:00')
const idleCodex = (n) => { const root = codexFixture(n); const d = path.join(root, '2026', '12', '13'); const t = new Date(SWEEP_NOW - 3600000); for (const f of fs.readdirSync(d)) fs.utimesSync(path.join(d, f), t, t); return root }

test('增量交接：断网时第一个就停下，不再一个个去试，也不记失败（联网后下次 tick 再来）', async () => {
  const codexRoot = idleCodex(4)
  const registry = path.join(tmp(), 'h.json')
  let calls = 0
  const askFn = async () => { calls++; throw new NetworkError('网络不可用') }
  const st = await sweepHandoffs({ now: SWEEP_NOW, codexRoot, projectsRoot: tmp(), askFn, root: tmp(), registry })
  assert.deepEqual([st.network, st.deferred, st.failed, calls], [true, 4, 0, 1])
  assert.deepEqual(JSON.parse(fs.readFileSync(registry, 'utf8')), {})
})

test('增量交接：超出墙钟预算就停，剩下的下次 tick 照样是候选（按登记表现算，不用另记待补列表）', async () => {
  const codexRoot = idleCodex(3)
  const brain = tmp()
  const registry = path.join(tmp(), 'h.json')
  let fake = 1000
  const askFn = async () => { fake += 6 * 60000; return '- 要点' } // 每次调用"花了" 6 分钟，预算 10 分钟
  const o = { now: SWEEP_NOW, codexRoot, projectsRoot: tmp(), askFn, root: brain, registry, clock: () => fake }
  const st = await sweepHandoffs(o)
  assert.deepEqual([st.done, st.deferred], [2, 1])
  const st2 = await sweepHandoffs(o)
  assert.deepEqual([st2.candidates, st2.done], [1, 1])
})

test('tick：跑完到点的任务后做一遍增量交接（同一时间只跑一个，失败只记日志）；主动关心不在 tick 里（在 her chat 的主动引擎里）', async () => {
  resetState()
  const order = []
  let release
  const sweepFn = async () => { order.push('sweep'); await new Promise((r) => { release = r }) }
  const a = tick({ now: new Date(), jobsCfg: {}, registry: {}, send: async () => [], sweepFn })
  await wait(20)
  await tick({ now: new Date(), jobsCfg: {}, registry: {}, send: async () => [], sweepFn }) // 前一个还在扫：跳过
  release(); await a
  assert.deepEqual(order, ['sweep'])
  await tick({ now: new Date(), jobsCfg: {}, registry: {}, send: async () => [], sweepFn: async () => { order.push('bad'); throw new Error('扫挂了') } })
  assert.deepEqual(order, ['sweep', 'bad'])
})

test('distill：配置了 catchUp（22:00 后合盖错过的那晚下次 tick 补跑）；窗口从上次成功的水位线起', async () => {
  const { config } = await import('../src/infrastructure/config.mjs')
  const { window } = await import('../src/memory/distill.mjs')
  assert.equal(config.jobs.distill.catchUp, true)
  const st = { jobs: { distill: { lastSuccessDate: '2026-12-12', lastSuccessAt: '2026-12-12T22:05:00+08:00', watermark: '2026-12-12T22:04:00+08:00' } } }
  assert.deepEqual(dueJobs(new Date('2026-12-14T08:00:00+08:00'), st, { distill: config.jobs.distill }, { distill: () => {} }), [{ name: 'distill', date: '2026-12-13', catchUp: true }])
  const now = new Date('2026-12-14T08:00:00+08:00')
  assert.equal(window({ date: '2026-12-13', now, jobState: st.jobs.distill }).from.toISOString(), new Date('2026-12-12T22:04:00+08:00').toISOString())
  assert.equal(window({ date: '2026-12-13', now, jobState: {} }).from.getTime(), now.getTime() - 86400000)
})

// ---------------- 日志限流 ----------------
test('logThrottled：同类错误 30 分钟最多一条，下一条带上省略数；errorKind 把网络类归为一类', () => {
  const file = path.join(LOG_DIR, `her-${localDate()}.log`)
  const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
  const key = `t-${Date.now()}`
  assert.equal(logThrottled(key, 'X 失败 1', { now: 0 }), true)
  assert.equal(logThrottled(key, 'X 失败 2', { now: 10 * 60000 }), false)
  assert.equal(logThrottled(key, 'X 失败 3', { now: 20 * 60000 }), false)
  assert.equal(logThrottled(key, 'X 失败 4', { now: 31 * 60000 }), true)
  const added = fs.readFileSync(file, 'utf8').slice(before.length)
  assert.match(added, /X 失败 1\n/)
  assert.doesNotMatch(added, /X 失败 2/)
  assert.match(added, /X 失败 4（之前 30 分钟内同类 2 条已省略）/)
  assert.equal(errorKind('lark-cli im 失败（exit 4）：{"type":"network","subtype":"dns","message":"lookup accounts.feishu.cn: no such host"}'), 'network')
  assert.equal(errorKind('lark-cli im 失败（超时 3600s）：EOF dial tcp: ECONNRESET'), 'network')
  assert.equal(errorKind('权限不足 code 99991672'), errorKind('权限不足 code 99991673'))
})

test('launchd 的 her tick 只派一个脱离进程组的 worker 就返回（不自己跑任务，launchd 下一次照样能起）', async () => {
  const { spawnTickWorker } = await import('../src/cli.mjs')
  const calls = []
  const pid = spawnTickWorker({ bin: '/x/bin/her', spawnFn: (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { pid: 4242, unref() { calls.push('unref') } } } })
  assert.equal(pid, 4242)
  assert.deepEqual(calls[0].args, ['/x/bin/her', 'tick', '--worker'])
  assert.equal(calls[0].opts.detached, true)
  assert.equal(calls[1], 'unref')
})

// ---------------- 审查修复（2026-12-14）----------------
test('审查 S5：别人刚建、还没写入内容的锁（空文件、很新）不当陈旧锁接管；旧的空锁才接管；建锁是原子的', () => {
  const dir = tmp()
  const f = path.join(dir, 'x.lock')
  fs.writeFileSync(f, '') // 旧版本 openSync('wx') 之后、写入之前
  assert.equal(state.acquireLock(f), null)
  const old = new Date(Date.now() - 60000)
  fs.utimesSync(f, old, old)
  const rel = state.acquireLock(f)
  assert.ok(rel, '超过 5 秒的空锁按陈旧接管')
  assert.equal(JSON.parse(fs.readFileSync(f, 'utf8')).pid, process.pid)
  assert.equal(state.acquireLock(f), null) // 自己持有：别的调用拿不到
  rel()
  assert.ok(!fs.existsSync(f))
  assert.deepEqual(fs.readdirSync(dir), []) // 临时文件都清掉了
})

