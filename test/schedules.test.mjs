import '../scripts/test-env.mjs' // 必须第一个：隔离 HER_HOME / HER_BRAIN
// 用户自定义定时任务：cron 解析与下次时间、补跑窗口、只补一次、命令、确认卡片撤销、内置任务改时间、守护进程执行
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { config } from '../src/infrastructure/config.mjs'
import { parseCron, nextRun, describeCron, minGapMin } from '../src/infrastructure/scheduler/cron.mjs'
import { createSchedule, loadSchedules, dueAction, cronAction, validateSchedule, resolveBuiltin, normHM, confirmTitle, isUndoReply, SCHEDULE_EVENTS, updateSchedule } from '../src/infrastructure/scheduler/schedules.mjs'
import { parseCommand } from '../src/tasks/thread-state.mjs'
import { ChatDaemon } from '../src/core/daemon.mjs'
import { mcpConfigPath } from '../src/tasks/run-session.mjs'
import { activeTools, callTool } from '../src/channels/mcp/brain-server.mjs'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'her-sched-'))
const T = (s) => Date.parse(s) // 带 +08:00
const local = (ms) => new Date(ms + 8 * 3600000).toISOString().slice(0, 16).replace('T', ' ')
const flush = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)) }

// ---------------- cron ----------------
test('cron 解析：5 段、范围、步长、列表、英文缩写、周 7=周日；不合法给中文错误', () => {
  const c = parseCron('*/15 9-17/4 1,15 JAN-MAR MON-FRI')
  assert.deepEqual([...c.minute], [0, 15, 30, 45])
  assert.deepEqual([...c.hour], [9, 13, 17])
  assert.deepEqual([...c.dom], [1, 15])
  assert.deepEqual([...c.month], [1, 2, 3])
  assert.deepEqual([...c.dow], [1, 2, 3, 4, 5])
  assert.deepEqual([...parseCron('0 9 * * 7').dow], [0])
  assert.throws(() => parseCron('0 9 * *'), /5 段/)
  assert.throws(() => parseCron('60 9 * * *'), /超出范围/)
  assert.throws(() => parseCron('0 9 * * FUN'), /不是合法的周/)
  assert.throws(() => parseCron('0 */0 * * *'), /步长/)
})

test('下次运行：每周（从周一 / 正好在点上）、工作日跨周末、每月跨年、31 日跳过小月、跨日', () => {
  const n = (expr, from) => local(nextRun(expr, T(from)))
  assert.equal(n('0 17 * * 5', '2026-12-14T11:00:00+08:00'), '2026-12-18 17:00') // 周一 → 周五
  assert.equal(n('0 17 * * 5', '2026-12-18T17:00:00+08:00'), '2026-12-25 17:00') // 严格大于：正好在点上 → 下周
  assert.equal(n('0 17 * * 5', '2026-12-18T16:59:30+08:00'), '2026-12-18 17:00')
  assert.equal(n('30 9 * * 1-5', '2026-12-18T10:00:00+08:00'), '2026-12-21 09:30') // 周五上午过了 → 下周一
  assert.equal(n('0 10 1 * *', '2026-12-14T00:00:00+08:00'), '2027-01-01 10:00') // 跨年
  assert.equal(n('0 10 31 * *', '2027-01-31T11:00:00+08:00'), '2027-03-31 10:00') // 2 月没有 31 日
  assert.equal(n('30 23 * * *', '2026-12-14T23:45:00+08:00'), '2026-12-15 23:30')
  assert.equal(n('0 0 * * *', '2026-12-31T23:59:30+08:00'), '2027-01-01 00:00')
  assert.equal(n('0 9 1 * 1', '2026-12-14T10:00:00+08:00'), '2026-12-21 09:00') // 日、周都限定 = 或：下一个周一比 1 日早
  assert.equal(nextRun('0 9 30 2 *', T('2026-12-14T00:00:00+08:00')), null) // 永远不会
})

test('时区按 Asia/Shanghai：UTC 还是周日时本地已是周一', () => {
  // 2026-12-13 22:00Z = 2026-12-14（周一）06:00 本地
  assert.equal(new Date(nextRun('0 7 * * 1', Date.parse('2026-12-13T22:00:00Z'))).toISOString(), '2026-12-13T23:00:00.000Z')
  // 2026-12-13 23:30Z = 周一 07:30 本地：今天的 07:00 已过 → 下周一
  assert.equal(new Date(nextRun('0 7 * * 1', Date.parse('2026-12-13T23:30:00Z'))).toISOString(), '2026-12-20T23:00:00.000Z')
  assert.equal(new Date(nextRun('0 8 * * *', Date.parse('2026-12-14T00:00:00Z'))).toISOString(), '2026-12-15T00:00:00.000Z')
})

test('中文描述、最短间隔', () => {
  assert.equal(describeCron('0 9 * * *'), '每天 09:00')
  assert.equal(describeCron('30 9 * * 1-5'), '工作日 09:30')
  assert.equal(describeCron('0 17 * * 5'), '每周五 17:00')
  assert.equal(describeCron('0 17 * * FRI'), '每周五 17:00')
  assert.equal(describeCron('0 10 * * 0,3'), '每周三、日 10:00')
  assert.equal(describeCron('0 10 * * 6,0'), '周末 10:00')
  assert.equal(describeCron('0 10 1 * *'), '每月 1 日 10:00')
  assert.equal(describeCron('5 * * * *'), '每小时第 5 分')
  assert.equal(describeCron('0 */2 * * *'), '每 2 小时（第 0 分）')
  assert.equal(describeCron('0 9 1-7 * 1'), 'cron 0 9 1-7 * 1')
  assert.equal(minGapMin('*/5 * * * *'), 5)
  assert.equal(minGapMin('0 9 * * *'), 1440)
})

test('建任务校验：太频繁、永不触发、空字段、prompt 里有密钥都拒绝；默认补跑窗口 6 小时', () => {
  const now = T('2026-12-14T11:00:00+08:00')
  assert.throws(() => validateSchedule({ title: 't', schedule: '*/5 * * * *', prompt: 'p' }, { now }), /太频繁/)
  assert.throws(() => validateSchedule({ title: 't', schedule: '0 9 30 2 *', prompt: 'p' }, { now }), /永远不会/)
  assert.throws(() => validateSchedule({ title: '', schedule: '0 9 * * *', prompt: 'p' }, { now }), /title/)
  assert.throws(() => validateSchedule({ title: 't', schedule: '每周五', prompt: 'p' }, { now }), /5 段/)
  assert.throws(() => validateSchedule({ title: 't', schedule: '0 9 * * *', prompt: 'token: ghp_abcdef' + 'x'.repeat(30) }, { now }), /密钥/)
  assert.equal(validateSchedule({ title: 't', schedule: '0  9 * *  *', prompt: 'p' }, { now }).catchUpHours, 6)
  assert.equal(validateSchedule({ title: 't', schedule: '0 9 * * *', prompt: 'p', catchUpHours: 0 }, { now }).catchUpHours, 0)
  assert.equal(validateSchedule({ title: 't', schedule: '0 9 * * *', prompt: 'p' }, { now }).cron, '0 9 * * *')
})

// ---------------- 到点判断 ----------------
test('补跑窗口：准点跑；晚了但在 catchUpHours 内补跑一次；超过就跳过；处理过的时刻不再跑', () => {
  const it = { id: '1', cron: '0 17 * * 5', enabled: true, catchUpHours: 6, createdAt: '2026-12-14T10:00:00+08:00', lastSlotAt: null }
  assert.equal(dueAction(it, T('2026-12-18T16:59:00+08:00')), null)
  assert.deepEqual(dueAction(it, T('2026-12-18T17:00:20+08:00')), { kind: 'run', slot: T('2026-12-18T17:00:00+08:00'), missed: 0, catchUp: false })
  assert.equal(dueAction({ ...it, lastSlotAt: '2026-12-18T17:00:00+08:00' }, T('2026-12-18T17:00:40+08:00')), null) // 只跑一次
  assert.deepEqual(dueAction(it, T('2026-12-18T22:30:00+08:00')), { kind: 'run', slot: T('2026-12-18T17:00:00+08:00'), missed: 0, catchUp: true })
  assert.deepEqual(dueAction(it, T('2026-12-18T23:30:00+08:00')), { kind: 'skip', slot: T('2026-12-18T17:00:00+08:00'), missed: 1 })
  assert.equal(dueAction({ ...it, enabled: false }, T('2026-12-18T17:00:20+08:00')), null)
  assert.equal(dueAction({ ...it, catchUpHours: 0 }, T('2026-12-18T17:01:00+08:00'))?.kind, 'run') // 0 = 只认准点（2 分钟内）
  assert.equal(dueAction({ ...it, catchUpHours: 0 }, T('2026-12-18T17:05:00+08:00'))?.kind, 'skip')
})

test('多次错过只补一次：合盖三天醒来，只补最近一次，更早的计为 missed', () => {
  const it = { id: '2', cron: '0 9 * * *', enabled: true, catchUpHours: 6, createdAt: '2026-12-01T00:00:00+08:00', lastSlotAt: '2026-12-14T09:00:00+08:00' }
  const a = dueAction(it, T('2026-12-17T10:00:00+08:00'))
  assert.deepEqual(a, { kind: 'run', slot: T('2026-12-17T09:00:00+08:00'), missed: 2, catchUp: true })
  assert.equal(dueAction({ ...it, lastSlotAt: new Date(a.slot).toISOString() }, T('2026-12-17T10:00:30+08:00')), null)
  assert.deepEqual(dueAction(it, T('2026-12-17T20:00:00+08:00')), { kind: 'skip', slot: T('2026-12-17T09:00:00+08:00'), missed: 3 })
})

// ---------------- 命令 ----------------
test('/cron 命令解析与内置任务名映射', () => {
  assert.deepEqual(parseCommand('/cron'), { cmd: 'cron', rest: '' })
  assert.deepEqual(parseCommand('/cron pause #3'), { cmd: 'cron', rest: 'pause #3' })
  assert.deepEqual(parseCommand('/CRON set 日报 18:00'), { cmd: 'cron', rest: 'set 日报 18:00' })
  assert.equal(parseCommand('/crontab'), null)
  assert.equal(resolveBuiltin('代码库日报'), 'repo-digest')
  assert.equal(resolveBuiltin('待办'), 'todo')
  assert.equal(resolveBuiltin('TODO'), 'todo')
  assert.equal(resolveBuiltin('日报'), 'daily-report')
  assert.equal(resolveBuiltin('整理'), 'distill')
  assert.equal(resolveBuiltin('周报'), null)
  assert.equal(normHM('9:05'), '09:05')
  assert.equal(normHM('18：30'), '18:30')
  assert.equal(normHM('24:00'), null)
  assert.equal(isUndoReply(' 撤销 '), true)
  assert.equal(isUndoReply('撤销吧'), false)
})

test('cronAction：列表、暂停、恢复（不补暂停期间的）、删除、run 只给编号', () => {
  const dir = tmp()
  const file = path.join(dir, 'schedules.json')
  const o = { file, configFile: path.join(dir, 'config.json'), stateFile: path.join(dir, 'state.json'), now: T('2026-12-14T11:00:00+08:00') }
  const it = createSchedule({ title: '本周 PR', schedule: '0 17 * * 5', prompt: '整理本周合并的 PR' }, { file, now: o.now })
  assert.equal(it.id, '1')
  let r = cronAction('', o)
  assert.match(r.text, /#1 ⏰ 本周 PR · 每周五 17:00 · 下次 12-18 17:00/)
  assert.match(r.text, /代码库日报（repo-digest）· 工作日 09:00 · 下次 12-15 09:00 · 内置/)
  assert.match(cronAction('pause #1', o).text, /已暂停 #1/)
  assert.match(cronAction('', o).text, /#1 ⏰ 本周 PR · 每周五 17:00 · 已暂停/)
  assert.match(cronAction('resume 1', { ...o, now: T('2026-12-19T09:00:00+08:00') }).text, /已恢复 #1「本周 PR」，下次 12-25 17:00/)
  assert.equal(loadSchedules(file).items[0].lastSlotAt, '2026-12-19T09:00:00+08:00')
  assert.equal(dueAction(loadSchedules(file).items[0], T('2026-12-19T09:00:30+08:00')), null) // 周五那次（暂停期间）不补
  assert.deepEqual(cronAction('run 1', o).runId, '1')
  assert.match(cronAction('run 9', o).text, /没有 #9/)
  assert.match(cronAction('rm 1', o).text, /已删除 #1/)
  assert.equal(loadSchedules(file).items.length, 0)
  assert.match(cronAction('frobnicate', o).text, /不认识/)
  assert.equal(createSchedule({ title: 'b', schedule: '0 9 * * *', prompt: 'p' }, { file, now: o.now }).id, '2') // 编号不复用
})

test('/cron set：改内置任务时间 / 周末开关写 config.json（保留其他字段）；config 坏了不覆盖', () => {
  const dir = tmp()
  const configFile = path.join(dir, 'config.json')
  fs.writeFileSync(configFile, JSON.stringify({ companion: { proactive: { enabled: true } }, jobs: { 'daily-report': { at: '18:00' } } }))
  const o = { file: path.join(dir, 's.json'), configFile, stateFile: path.join(dir, 'state.json') }
  assert.match(cronAction('set 日报 18:30', o).text, /已改 日报（daily-report）：工作日 18:30。/)
  assert.match(cronAction('set todo 9:45', o).text, /09:45（tick 在 :00\/:30 跑/)
  assert.match(cronAction('set 整理 weekends off', o).text, /工作日 22:00/)
  assert.match(cronAction('set 代码库日报 08:30 weekends on', o).text, /每天 08:30/)
  const cfg = JSON.parse(fs.readFileSync(configFile, 'utf8'))
  assert.deepEqual(cfg, { companion: { proactive: { enabled: true } }, jobs: { 'daily-report': { at: '18:30' }, todo: { at: '09:45' }, distill: { weekends: false }, 'repo-digest': { at: '08:30', weekends: true } } })
  assert.match(cronAction('set 日报 25:00', o).text, /不是 HH:MM/)
  assert.throws(() => cronAction('set 周报 10:00', o), /没有叫「周报」的内置任务/)
  fs.writeFileSync(configFile, '{ broken')
  assert.throws(() => cronAction('set 日报 18:00', o), /不是合法 JSON/)
  assert.equal(fs.readFileSync(configFile, 'utf8'), '{ broken')
})

// ---------------- MCP 工具 ----------------
test('schedule_create 只在 HER_SCHEDULE_TOOLS=1 时暴露；建好写入 schedules.json，并在飞书会话的 outbox 留事件', async () => {
  assert.ok(!activeTools({}).some((t) => t.name === 'schedule_create'))
  assert.ok(activeTools({ HER_SCHEDULE_TOOLS: '1' }).some((t) => t.name === 'schedule_create'))
  assert.ok(!activeTools({ HER_SCHEDULE_TOOLS: '1', HER_MCP_TOOLS: 'brain_search' }).some((t) => t.name === 'schedule_create'))
  const dir = tmp()
  const outbox = path.join(dir, 'outbox')
  fs.mkdirSync(outbox)
  const file = path.join(dir, 'schedules.json')
  const text = await callTool('schedule_create', { title: '本周 PR', schedule: '0 17 * * 5', prompt: '整理本周 Example-Org 合并的 PR' }, { env: { HER_CHAT_OUTBOX: outbox }, schedulesFile: file, now: new Date('2026-12-14T11:00:00+08:00') })
  assert.match(text, /已建定时任务 #1：⏰ 本周 PR · 每周五 17:00 · 下次 12-18 17:00/)
  assert.match(text, /撤销/)
  assert.equal(loadSchedules(file).items[0].createdVia, 'feishu')
  assert.equal(JSON.parse(fs.readFileSync(path.join(outbox, SCHEDULE_EVENTS), 'utf8')).id, '1')
  assert.throws(() => callTool('schedule_create', { title: 'x', schedule: '* * * * *', prompt: 'p' }, { env: {}, schedulesFile: file }), /太频繁/)
})

// ---------------- 守护进程 ----------------
const OWNER = 'ou_owner'
const ev = (o) => ({ chat_id: 'oc_1', chat_type: 'p2p', content: 'hi', create_time: String(Date.now()), message_id: 'om_1', message_type: 'text', sender_id: OWNER, sender_type: 'user', ...o })
function recIO() {
  const out = []
  let n = 0
  const md = (card) => card.body.elements[0].content
  return {
    out,
    reply: async (id, title, text, template, o = {}) => { out.push({ action: 'reply', id, title, md: text, template, inThread: !!o.inThread }); return [`om_r${++n}`] },
    send: async (title, text, template) => { const id = `om_send${++n}`; out.push({ action: 'send', id, title, md: text, template }); return [id] },
    replyCard: async (id, card, o = {}) => { const mid = `om_card${++n}`; out.push({ action: 'card', id, cardId: mid, title: card.header.title.content, md: md(card), inThread: o.inThread }); return { message_id: mid, root_id: id, thread_id: `omt_${id}` } },
    patchCard: async (cardId, card) => { out.push({ action: 'patch', cardId, title: card.header.title.content, md: md(card), template: card.header.template }) },
    attach: async () => {},
    react: async (id, emoji) => { out.push({ action: 'react', id, emoji }); return `r${++n}` },
    unreact: async () => {},
  }
}
function mk({ now, runFn, dir = tmp() } = {}) {
  const io = recIO()
  const calls = []
  const fn = runFn || ((opts) => { let resolve; const promise = new Promise((r) => { resolve = r }); calls.push({ opts, resolve }); return { promise, stop() {}, pid: 1 } })
  const clock = { t: now }
  const d = new ChatDaemon({
    io, cfg: { ...config.chat, ownerOpenId: OWNER, cwd: dir, effort: null }, stateFile: path.join(dir, 'chat', 'state.json'), runFn: fn, now: () => clock.t,
    contextFn: () => '', handoffFn: async () => null, projectsRoot: dir, mcpConfig: false, catchUp: false,
    schedulesFile: path.join(dir, 'schedules.json'), runSchedules: true, configFile: path.join(dir, 'config.json'), jobsStateFile: path.join(dir, 'state.json'),
  })
  return { d, io, calls, clock, dir, file: path.join(dir, 'schedules.json') }
}
const okRes = (text, sid = 'sess-s1') => ({ sawInit: true, sessionId: sid, lastText: text, elapsedMs: 12000, stopReason: null, result: { text, isError: false, subtype: 'success', costUsd: 0.2, errors: [], numTurns: 2 } })

test('守护进程：到点发「⏰ 标题」卡片开新话题跑 prompt，结果更新在这张卡片上；同一时刻只跑一次；在话题里回复接着这个会话', async () => {
  const { d, io, calls, clock, file } = mk({ now: T('2026-12-18T16:59:00+08:00') })
  createSchedule({ title: '本周 PR', schedule: '0 17 * * 5', prompt: '整理本周 Example-Org 合并的 PR' }, { file, now: T('2026-12-14T11:00:00+08:00') })
  d.cap.schedules.check()
  await flush()
  assert.equal(calls.length, 0)
  clock.t = T('2026-12-18T17:00:20+08:00')
  d.cap.schedules.check()
  await flush()
  const start = io.out.find((o) => o.action === 'send')
  assert.equal(start.title, '⏰ 本周 PR')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].opts.prompt, '整理本周 Example-Org 合并的 PR')
  assert.match(calls[0].opts.system, /定时任务「本周 PR」（每周五 17:00）到点了/)
  assert.equal(calls[0].opts.sessionId, null)
  d.cap.schedules.check() // 还在跑、同一时刻：不再起
  await flush()
  assert.equal(calls.length, 1)
  calls[0].resolve(okRes('本周合并了 3 个 PR'))
  await flush(30)
  const last = io.out.filter((o) => o.action === 'patch' && o.cardId === start.id).at(-1)
  assert.match(last.title, /^⏰ 本周 PR · 完成/)
  assert.match(last.md, /本周合并了 3 个 PR/)
  assert.ok(!io.out.some((o) => o.action === 'react')) // 根是机器人自己的卡片，不加表情
  const it = loadSchedules(file).items[0]
  assert.equal(it.lastStatus, 'ok')
  assert.equal(it.lastSlotAt, '2026-12-18T17:00:00+08:00')
  assert.ok(it.lastRunAt)
  clock.t = T('2026-12-18T17:01:00+08:00')
  d.cap.schedules.check()
  await flush()
  assert.equal(calls.length, 1)
  // 用户 在这张卡片的话题里回复：续同一个会话
  await d.handleEvent(ev({ message_id: 'om_u1', content: '只看 demo_backend', root_id: start.id, thread_id: 'omt_x' }))
  await flush()
  assert.equal(calls.length, 2)
  assert.equal(calls[1].opts.sessionId, 'sess-s1')
  assert.doesNotMatch(calls[1].opts.system, /定时任务「本周 PR」/)
})

test('守护进程：醒来时错过超过补跑窗口 → 不跑，发一张简短的「已跳过」卡片；窗口内只补一次并注明', async () => {
  const { d, io, calls, clock, file } = mk({ now: T('2026-12-19T09:00:00+08:00') })
  createSchedule({ title: '本周 PR', schedule: '0 17 * * 5', prompt: 'p' }, { file, now: T('2026-12-14T11:00:00+08:00') })
  createSchedule({ title: '早报', schedule: '0 8 * * *', prompt: 'q', catchUpHours: 2 }, { file, now: T('2026-12-16T11:00:00+08:00') })
  d.cap.schedules.check()
  await flush(20)
  const skip = io.out.find((o) => o.action === 'send' && /已跳过/.test(o.title))
  assert.equal(skip.title, '⏰ 本周 PR · 已跳过')
  assert.match(skip.md, /本该 12-18 17:00 跑.*超过补跑窗口 6 小时/)
  assert.match(skip.md, /下次 12-25 17:00/)
  const run = io.out.find((o) => o.action === 'send' && o.title === '⏰ 早报')
  assert.match(run.md, /补跑：本该 12-19 08:00 跑/)
  assert.match(run.md, /期间还错过 2 次，只补这一次/) // 12-17、12-18 两天的
  assert.equal(calls.length, 1)
  assert.equal(loadSchedules(file).items.find((x) => x.id === '1').lastStatus, 'skipped')
  clock.t = T('2026-12-19T09:00:40+08:00')
  d.cap.schedules.check()
  await flush()
  assert.equal(io.out.filter((o) => o.action === 'send').length, 2)
  assert.equal(calls.length, 1)
})

test('守护进程：会话里 schedule_create 后发确认卡片；对卡片回复「撤销」（整句）删除任务，不交给 claude', async () => {
  const dir = tmp()
  const file = path.join(dir, 'schedules.json')
  const runs = []
  const runFn = (opts) => {
    runs.push(opts)
    if (runs.length === 1) { // 模拟 claude 调了 schedule_create（brain MCP 进程写 schedules.json 和 outbox 事件）
      return { promise: Promise.resolve().then(() => callTool('schedule_create', { title: '本周 PR', schedule: '0 17 * * 5', prompt: '整理本周 PR' }, { env: { HER_CHAT_OUTBOX: opts.env.HER_CHAT_OUTBOX }, schedulesFile: file, now: new Date('2026-12-14T11:00:00+08:00') })).then(() => okRes('建好了：每周五 17:00')), stop() {}, pid: 1 }
    }
    return { promise: Promise.resolve(okRes('ok', 'sess-2')), stop() {}, pid: 1 }
  }
  const { d, io } = mk({ now: T('2026-12-14T11:00:00+08:00'), runFn, dir })
  await d.handleEvent(ev({ message_id: 'om_a', content: '每周五 17:00 帮我整理本周 Example-Org 合并的 PR' }))
  for (let i = 0; i < 20 && !io.out.some((o) => o.action === 'card' && /^⏰/.test(o.title)); i++) await flush()
  const card = io.out.find((o) => o.action === 'card' && /^⏰/.test(o.title))
  assert.equal(card.title, '⏰ 本周 PR · 每周五 17:00 · 下次 12-18 17:00')
  assert.equal(card.inThread, true)
  assert.match(card.md, /回复「撤销」即删除/)
  assert.equal(runs[0].mcpConfig, null) // 测试不生成 MCP 配置；真实运行时 brain 带 HER_SCHEDULE_TOOLS=1（见下一条）
  // 不是整句「撤销」：照常交给 claude
  await d.handleEvent(ev({ message_id: 'om_b', content: '撤销之前先告诉我下次什么时候', reply_to: card.cardId, root_id: 'om_a', thread_id: 'omt_om_a' }))
  await flush(20)
  assert.equal(runs.length, 2)
  assert.equal(loadSchedules(file).items.length, 1)
  // 整句「撤销」回复确认卡片：删掉，卡片改灰
  await d.handleEvent(ev({ message_id: 'om_c', content: ' 撤销 ', reply_to: card.cardId, root_id: 'om_a', thread_id: 'omt_om_a' }))
  await flush(20)
  assert.equal(runs.length, 2)
  assert.equal(loadSchedules(file).items.length, 0)
  const p = io.out.filter((o) => o.action === 'patch' && o.cardId === card.cardId).at(-1)
  assert.equal(p.title, '⏰ 本周 PR · 已撤销')
  assert.equal(p.template, 'grey')
  await d.handleEvent(ev({ message_id: 'om_d', content: '撤销', reply_to: card.cardId, root_id: 'om_a', thread_id: 'omt_om_a' }))
  await flush(20)
  assert.match(io.out.at(-1).title, /已经撤销过了/)
})

test('守护进程：私聊会话的 brain MCP 带 HER_SCHEDULE_TOOLS=1；/cron 列表、/cron run 立即跑、her cron run 的请求由心跳接手', async () => {
  const dir = tmp()
  const d0 = new ChatDaemon({ io: recIO(), cfg: { ...config.chat, ownerOpenId: OWNER, cwd: dir }, stateFile: path.join(dir, 'chat', 'state.json'), runFn: () => ({ promise: Promise.resolve(okRes('x')), stop() {}, pid: 1 }), contextFn: () => '', handoffFn: async () => null, projectsRoot: dir, mcpConfig: true, catchUp: false })
  const cfgFile = mcpConfigPath(d0, {})
  assert.equal(JSON.parse(fs.readFileSync(cfgFile, 'utf8')).mcpServers.brain.env.HER_SCHEDULE_TOOLS, '1')

  const { d, io, calls, file } = mk({ now: T('2026-12-14T11:00:00+08:00') })
  createSchedule({ title: '本周 PR', schedule: '0 17 * * 5', prompt: '整理' }, { file, now: T('2026-12-14T10:00:00+08:00') })
  await d.handleEvent(ev({ message_id: 'om_l', content: '/cron' }))
  await flush()
  assert.match(io.out.at(-1).md, /#1 ⏰ 本周 PR · 每周五 17:00 · 下次 12-18 17:00/)
  await d.handleEvent(ev({ message_id: 'om_r', content: '/cron run 1' }))
  await flush(20)
  assert.equal(calls.length, 1)
  assert.match(io.out.find((o) => o.action === 'send').md, /手动运行/)
  calls[0].resolve(okRes('done'))
  await flush(20)
  updateSchedule('1', (x) => { x.runNow = true }, file)
  d.cap.schedules.check()
  await flush(20)
  assert.equal(calls.length, 2)
  assert.equal(loadSchedules(file).items[0].runNow, undefined)
  assert.equal(loadSchedules(file).items[0].lastSlotAt, null) // 手动运行不动计划时刻
  assert.equal(confirmTitle(loadSchedules(file).items[0], T('2026-12-14T11:00:00+08:00')), '⏰ 本周 PR · 每周五 17:00 · 下次 12-18 17:00')
})

// ---------------- 审查修复（2026-12-14）----------------
test('审查 S1：「⏰」卡片没发出去（醒来时还没联网）→ 心跳重试，联网后照样跑；断网不算尝试次数；超出窗口放弃', async () => {
  const { d, io, calls, clock, file } = mk({ now: T('2026-12-19T09:00:00+08:00') })
  createSchedule({ title: '早报', schedule: '0 8 * * *', prompt: 'q' }, { file, now: T('2026-12-18T10:00:00+08:00') })
  let up = false, sendsTried = 0
  const send = io.send
  io.send = async (...a) => { sendsTried++; if (!up) throw new Error('fetch failed (ENOTFOUND open.feishu.cn)'); return send(...a) }
  d.cap.schedules.check()
  await flush(20)
  let it = loadSchedules(file).items[0]
  assert.equal(it.lastStatus, 'card-failed')
  assert.equal(it.retrySlot, T('2026-12-19T08:00:00+08:00'))
  assert.equal(it.retryAttempts, 0) // 断网不算
  clock.t = T('2026-12-19T09:00:30+08:00')
  d.cap.schedules.check()
  await flush(20)
  assert.equal(calls.length, 0)
  up = true
  clock.t = T('2026-12-19T09:01:00+08:00')
  d.cap.schedules.check()
  await flush(20)
  assert.equal(calls.length, 1)
  assert.match(io.out.find((o) => o.action === 'send' && o.title === '⏰ 早报').md, /补跑：本该 12-19 08:00 跑/)
  it = loadSchedules(file).items[0]
  assert.equal(it.retrySlot, undefined)
  clock.t = T('2026-12-19T09:01:30+08:00')
  d.cap.schedules.check()
  await flush(20)
  assert.equal(calls.length, 1)
  // 非网络错误：最多 5 次；超出窗口放弃
  const x = mk({ now: T('2026-12-19T08:00:10+08:00') })
  createSchedule({ title: '早报', schedule: '0 8 * * *', prompt: 'q', catchUpHours: 1 }, { file: x.file, now: T('2026-12-18T10:00:00+08:00') })
  x.io.send = async () => { throw new Error('HTTP 400 invalid card') }
  for (let i = 0; i < 8; i++) { x.clock.t += 30000; x.d.cap.schedules.check(); await flush(20) }
  const y = loadSchedules(x.file).items[0]
  assert.equal(y.retrySlot, undefined)
  assert.equal(y.lastStatus, 'card-failed')
  assert.equal(x.calls.length, 0)
})

test('审查 S2：schedules.json 读不懂时不写（不清空任务、不重置编号）；对旧确认卡片「撤销」不会删掉编号相同的新任务', async () => {
  const dir = tmp()
  const file = path.join(dir, 'schedules.json')
  createSchedule({ title: 'A', schedule: '0 9 * * *', prompt: 'a' }, { file })
  const broken = fs.readFileSync(file, 'utf8').replace(/\}\s*$/, ',}')
  fs.writeFileSync(file, broken)
  assert.throws(() => loadSchedules(file), /不是合法 JSON/)
  assert.throws(() => updateSchedule('9', () => {}, file), /不是合法 JSON/)
  assert.throws(() => cronAction('pause 9', { file, configFile: path.join(dir, 'c.json'), stateFile: path.join(dir, 's.json') }), /不是合法 JSON/) // /cron 回复"没改成：…"，不写
  assert.equal(fs.readFileSync(file, 'utf8'), broken) // 原样留着
  assert.deepEqual(loadSchedules(path.join(dir, 'none.json')), { nextId: 1, items: [] })
  // 撤销按创建时间核对
  const { d, io, file: f2 } = mk({ now: T('2026-12-14T11:00:00+08:00') })
  const old = createSchedule({ title: '旧的', schedule: '0 9 * * *', prompt: 'a' }, { file: f2, now: T('2026-12-10T10:00:00+08:00') })
  d.state.scheduleCards.om_conf = { scheduleId: old.id, scheduleCreatedAt: old.createdAt, title: '旧的', createdAt: Date.now(), status: 'active', md: '' }
  fs.writeFileSync(f2, JSON.stringify({ nextId: 2, items: [{ ...old, title: '新的', createdAt: '2026-12-14T10:00:00+08:00' }] }))
  await d.handleEvent(ev({ message_id: 'om_u', content: '撤销', reply_to: 'om_conf', root_id: 'om_x', thread_id: 'omt_x' }))
  assert.equal(loadSchedules(f2).items.length, 1)
  assert.equal(loadSchedules(f2).items[0].title, '新的')
  assert.match(io.out.at(-1).title, /已经不在了/)
})

test('审查 S9：定时任务最多占 maxConcurrent-1 个名额，用户 新发的消息不用等它们', async () => {
  const { d, calls, clock, file } = mk({ now: T('2026-12-19T09:00:00+08:00') })
  for (const t of ['A', 'B', 'C']) createSchedule({ title: t, schedule: '0 8 * * *', prompt: t }, { file, now: T('2026-12-18T10:00:00+08:00') })
  d.cap.schedules.check()
  await flush(30)
  assert.equal(calls.length, 2) // 3 个名额，定时任务只占 2 个
  await d.handleEvent(ev({ message_id: 'om_new', content: '急事' }))
  await flush(10)
  assert.equal(calls.length, 3)
  assert.equal(calls[2].opts.prompt, '急事')
})
