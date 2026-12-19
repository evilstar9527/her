// ~/.her/gate/：state.json（水位线、去重、排队、已提醒、发过的主动消息（事件提醒 + 主动关心）、主动关心的评估时间、卡片 → 事件、开关、统计）、decisions.jsonl（每个事件的去向）、feedback.jsonl（用户 的反馈）。
// her chat（轮询、反馈、/companion gate）和 her gate run（命令行）都会写 state.json：每次"拿锁 → 重新读盘 → 改 → 原子写"。
import fs from 'node:fs'
import path from 'node:path'
import { STATE_DIR, config } from '../../infrastructure/config.mjs'
import { acquireLock } from '../../infrastructure/scheduler/state.mjs'
import { readJSON, writeFileAtomic, localDate, log, redact } from '../../infrastructure/util.mjs'

export const GATE_DIR = path.join(STATE_DIR, 'gate')
export const GATE_STATE = path.join(GATE_DIR, 'state.json')
export const DECISIONS = path.join(GATE_DIR, 'decisions.jsonl')
export const FEEDBACK = path.join(GATE_DIR, 'feedback.jsonl')
export const POLL_LOCK = path.join(GATE_DIR, 'poll.lock')

const DAY = 86400000
export const LIMITS = { seen: 3000, seenDays: 7, notifiedDays: 30, sent: 200, cards: 200, held: 50, days: 14 }

export const emptyGateState = () => ({
  off: false, // /companion gate off（运行时开关；config.gate.enabled 是总开关）
  watermarks: {}, // source → { at, historyId? }
  seen: {}, // 事件 id → 首次处理时间（去重）
  queue: [], // 分诊没调通、等下次重试的事件
  held: [], // 放行了但没到发送间隔、攒着下次合并发的事件
  notified: {}, // 事件 id → 发过消息的时间（同一事件绝不发两次）
  sent: [], // 主动消息（唯一一份记录，限流都看它）：[{ id, at, kind: 'event' | 'care', eventIds, urgent, text, cardId?, channel?, subject?, reason?, mode? }]
  care: { lastEvalAt: null, lastSleepEvalAt: null, sleepReminderNight: null, migrated: false }, // 主动关心：评估时间（LLM 调用前记）、睡觉提醒按"夜"每晚一条
  cards: {}, // 卡片（及其语音）message_id → { at, eventIds, events: [{ id, source, sender, kind, combo }], urgent }
  lastPoll: {}, // source → { at, ok, n?, error?, unauthorized? }
  unauthorized: {}, // source → { at, error, scope }：lark-cli 报 missing_scope 的来源，停止拉取（每 unauthorizedRecheckHours 悄悄再试一次）
  bailian: null, // { at, ok, error? }
  days: {}, // YYYY-MM-DD → { events, passed, sent }
})

export const loadGateState = (file = GATE_STATE) => ({ ...emptyGateState(), ...readJSON(file, {}) })

// 各集合限长：seen 按时间留最近的；notified 留 30 天；sent / cards / held / days 留最近的
export function prune(st, now = Date.now()) {
  const keepRecent = (obj, maxAge, max) => Object.fromEntries(Object.entries(obj || {}).filter(([, t]) => now - t < maxAge).sort((a, b) => b[1] - a[1]).slice(0, max))
  st.seen = keepRecent(st.seen, LIMITS.seenDays * DAY, LIMITS.seen)
  st.notified = keepRecent(st.notified, LIMITS.notifiedDays * DAY, 10000)
  st.sent = (st.sent || []).slice(-LIMITS.sent)
  st.cards = Object.fromEntries(Object.entries(st.cards || {}).sort((a, b) => (b[1].at || 0) - (a[1].at || 0)).slice(0, LIMITS.cards))
  st.held = (st.held || []).slice(-LIMITS.held)
  st.days = Object.fromEntries(Object.entries(st.days || {}).sort().slice(-LIMITS.days))
  return st
}

// 一次性迁移：主动关心原来记在 ~/.her/companion/state.json（sent / lastEvalAt / lastSleepEvalAt / sleepReminderNight），搬进来后只看这里。
// 旧文件不改（只读一次），care.migrated 标记做过了
export function migrateCare(st, companion = {}) {
  if (st.care?.migrated) return st
  const c = st.care || {}
  st.care = { lastEvalAt: c.lastEvalAt ?? companion.lastEvalAt ?? null, lastSleepEvalAt: c.lastSleepEvalAt ?? companion.lastSleepEvalAt ?? null, sleepReminderNight: c.sleepReminderNight ?? companion.sleepReminderNight ?? null, migrated: true }
  const ids = new Set((st.sent || []).map((x) => x.id))
  const old = (companion.sent || []).filter((x) => !x.pending && x.at).map((x) => ({ ...x, id: x.id || `companion-${x.at}`, kind: 'care', eventIds: [], urgent: false }))
  st.sent = [...(st.sent || []), ...old.filter((x) => !ids.has(x.id))].sort((a, b) => a.at - b.at)
  return st
}

const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
export function updateGateState(fn, file = GATE_STATE) {
  let release = null
  for (let i = 0; i < 120 && !(release = acquireLock(`${file}.lock`)); i++) sleepMs(25)
  if (!release) throw new Error(`拿不到 ${file}.lock`)
  try {
    const st = loadGateState(file)
    const r = fn(st)
    writeFileAtomic(file, JSON.stringify(prune(st), null, 2) + '\n', 0o600)
    return r
  } finally { release() }
}

export function bumpDay(st, now, k, n = 1) {
  const d = localDate(now)
  st.days[d] ||= { events: 0, passed: 0, sent: 0 }
  st.days[d][k] = (st.days[d][k] || 0) + n
}

// jsonl 追加；超过 maxBytes 先轮转成 .1（只留一份旧的）
export function appendJsonl(file, rows, { maxBytes = config.gate?.logMaxBytes || 5 * 1024 * 1024 } = {}) {
  if (!rows?.length) return
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    try { if (fs.statSync(file).size > maxBytes) fs.renameSync(file, file.replace(/\.jsonl$/, '.1.jsonl')) } catch {}
    fs.appendFileSync(file, rows.map((r) => redact(JSON.stringify(r))).join('\n') + '\n', { mode: 0o600 })
  } catch (e) { log(`gate 写 ${path.basename(file)} 失败：${e.message}`) }
}

export function readJsonl(file, n = Infinity) {
  let text = ''
  try { text = fs.readFileSync(file, 'utf8') } catch { return [] }
  const rows = []
  for (const line of text.split('\n')) { if (!line.trim()) continue; try { rows.push(JSON.parse(line)) } catch {} }
  return Number.isFinite(n) ? rows.slice(-n) : rows
}
