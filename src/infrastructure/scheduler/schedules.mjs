// 用户自定义定时任务：~/.her/schedules.json 的读写（短锁 + 原子写）、到点判断（含补跑窗口）、/cron 与 her cron 的共用逻辑、内置任务改时间（写 ~/.her/config.json）。
// 执行在 her chat 守护进程里（channels/feishu/caps/schedules.mjs）：每个到点的任务开一个新话题会话跑 prompt。
// schedules.json：{ nextId, items: [{ id, title, cron, prompt, enabled, createdAt, lastRunAt, lastStatus, catchUpHours, lastSlotAt, runNow?, createdVia }] }
//   lastSlotAt：最近一个已处理（跑了或跳过）的计划时刻——到点判断从它往后看；runNow：her cron run 请求守护进程立即跑一次
import fs from 'node:fs'
import {stateText} from '../storage/state.mjs'
import path from 'node:path'
import { config, STATE_DIR, CONFIG_FILE, loadConfig } from '../config.mjs'
import { STATE_FILE, withLockSync } from './state.mjs'
import { parseCron, nextRun, runsBetween, minGapMin, describeCron } from './cron.mjs'
import { readJSON, writeFileAtomic, isoLocal, localStamp, clip, oneLine, containsSecret } from '../util.mjs'

export const SCHEDULES_FILE = path.join(STATE_DIR, 'schedules.json')
export const SCHEDULE_EVENTS = '.schedule-events.jsonl' // 飞书会话里 schedule_create 写到 $HER_CHAT_OUTBOX 的事件（守护进程据此发确认卡片）

// ---------------- 存储 ----------------
// 文件不存在 = 空；存在但读不懂（手改坏了、写坏了）就抛错，绝不当成空的——否则下一次任意写入会把全部任务清掉、编号从 1 重来
export function loadSchedules(file = SCHEDULES_FILE) {
  let raw
  try { raw = stateText(file) } catch (e) { if (e.code === 'ENOENT') raw = null; else throw new Error(`读不了 ${file}：${e.message}`) }
  let db = null
  if (raw != null && raw.trim()) {
    try { db = JSON.parse(raw) } catch (e) { throw new Error(`${file} 不是合法 JSON（${e.message}），定时任务暂停读写；修好这个文件即可恢复（不会自动清空）`) }
    if (!db || typeof db !== 'object' || (db.items != null && !Array.isArray(db.items))) throw new Error(`${file} 格式不对（items 不是数组），定时任务暂停读写`)
  }
  const items = Array.isArray(db?.items) ? db.items.filter((x) => x?.id && x.cron) : []
  return { nextId: Math.max(Number(db?.nextId) || 1, ...items.map((x) => Number(x.id) + 1 || 1)), items }
}
export const saveSchedules = (db, file = SCHEDULES_FILE) => writeFileAtomic(file, JSON.stringify(db, null, 2) + '\n', 0o600)
// 读-改-写（持 schedules.json.lock）：守护进程、her cron、schedule_create（brain MCP 进程）都可能同时改。文件读不懂时 loadSchedules 抛错，不会写
export const mutateSchedules = (fn, file = SCHEDULES_FILE) => withLockSync(`${file}.lock`, () => { const db = loadSchedules(file); const r = fn(db); saveSchedules(db, file); return r })

export const normId = (s) => String(s ?? '').trim().replace(/^#/, '')
export const findSchedule = (db, id) => db.items.find((x) => x.id === normId(id)) || null

// 校验并规范化 { title, schedule|cron, prompt, catchUpHours }；不合法抛错（中文，模型/用户看得懂）
export function validateSchedule(input, { now = Date.now(), cfg = config.schedules || {} } = {}) {
  const title = clip(oneLine(input.title), 40)
  const prompt = String(input.prompt ?? '').trim()
  const cron = String(input.schedule ?? input.cron ?? '').trim()
  if (!title) throw new Error('title 不能为空')
  if (!prompt) throw new Error('prompt 不能为空')
  if (prompt.length > (cfg.maxPromptChars || 4000)) throw new Error(`prompt 太长（${prompt.length} 字，上限 ${cfg.maxPromptChars || 4000}）`)
  if (containsSecret(`${title}\n${prompt}`)) throw new Error('title / prompt 里疑似有密钥值：定时任务的 prompt 会存盘、每次发给模型，不要放密钥（写它在哪即可）')
  const c = parseCron(cron) // 自然语言要先由模型转成 cron
  if (nextRun(c, now) == null) throw new Error(`cron「${c.expr}」永远不会触发`)
  const gap = minGapMin(c, now)
  if (gap < (cfg.minIntervalMin ?? 30)) throw new Error(`太频繁：相邻两次只隔 ${gap} 分钟（最短 ${cfg.minIntervalMin ?? 30} 分钟）`)
  const ch = input.catchUpHours == null || input.catchUpHours === '' ? (cfg.catchUpHours ?? 6) : Number(input.catchUpHours)
  if (!(ch >= 0 && ch <= 168)) throw new Error('catchUpHours 要在 0-168 之间')
  return { title, prompt, cron: c.expr, catchUpHours: ch }
}

export function createSchedule(input, { file = SCHEDULES_FILE, now = Date.now(), createdVia = 'cli', cfg } = {}) {
  const v = validateSchedule(input, { now, cfg })
  return mutateSchedules((db) => {
    const item = { id: String(db.nextId++), ...v, enabled: true, createdAt: isoLocal(new Date(now)), lastRunAt: null, lastStatus: null, lastSlotAt: null, createdVia }
    db.items.push(item)
    return item
  }, file)
}

// 改一个任务（fn(item) 原地改）；找不到返回 null
export const updateSchedule = (id, fn, file = SCHEDULES_FILE) => mutateSchedules((db) => { const x = findSchedule(db, id); if (x) fn(x); return x }, file)
export const removeSchedule = (id, file = SCHEDULES_FILE) => mutateSchedules((db) => {
  const i = db.items.findIndex((x) => x.id === normId(id))
  return i < 0 ? null : db.items.splice(i, 1)[0]
}, file)

// ---------------- 到点判断（纯函数） ----------------
// 从 lastSlotAt（没有就 createdAt）往后看：没到点 → null；
// 最近一个该跑的时刻离现在不超过 catchUpHours → { kind: 'run', slot, missed（更早错过、不再补的次数）, catchUp（晚于 2 分钟 = 补跑）}；
// 超过 → { kind: 'skip', slot, missed（这次一共错过几次）}。调用方先把 lastSlotAt 记成 slot 再执行，所以多次错过只补一次
export function dueAction(item, now) {
  if (!item?.enabled) return null
  let c
  try { c = parseCron(item.cron) } catch { return null }
  const base = Date.parse(item.lastSlotAt || item.createdAt || '') || now
  const slots = runsBetween(c, base, now, 10000)
  if (!slots.length) return null
  const slot = slots.at(-1)
  const late = now - slot
  const ON_TIME = 2 * 60000 // 心跳 30 秒一次：2 分钟内都算准点（catchUpHours=0 也照跑）
  if (late <= Math.max(ON_TIME, (item.catchUpHours ?? config.schedules?.catchUpHours ?? 6) * 3600000)) return { kind: 'run', slot, missed: slots.length - 1, catchUp: late > ON_TIME }
  return { kind: 'skip', slot, missed: slots.length }
}

export const nextOf = (item, now = Date.now()) => { try { return nextRun(item.cron, now) } catch { return null } }
export const stamp = (ms) => localStamp(new Date(ms)).slice(5) // 12-18 17:00

// 下一个要跑的自定义任务 { item, at }；没有返回 null
export function upcoming(items, now = Date.now()) {
  let best = null
  for (const it of items.filter((x) => x.enabled)) { const at = nextOf(it, now); if (at != null && (!best || at < best.at)) best = { item: it, at } }
  return best
}

// ---------------- 内置任务 ----------------
export const BUILTIN = { 'repo-digest': '代码库日报', todo: '待办', 'daily-report': '日报', distill: '整理', inbox: '待合入' }
const ALIAS = { 代码库日报: 'repo-digest', 待办: 'todo', todo: 'todo', 日报: 'daily-report', 整理: 'distill', 待合入: 'inbox', 'repo-digest': 'repo-digest', 'daily-report': 'daily-report', distill: 'distill', inbox: 'inbox' }
export const resolveBuiltin = (s) => ALIAS[String(s ?? '').trim().toLowerCase()] || null
export const builtinCron = (c) => { const [h, m] = String(c.at).split(':').map(Number); return `${m} ${h} * * ${c.weekends === false ? '1-5' : '*'}` }

// 改内置任务的时间 / 周末开关：写 ~/.her/config.json 的 jobs.<name>（文件读不出来就不写，免得把别的覆盖设置冲掉）。下一次 tick 生效
export function setBuiltin(name, { at, weekends } = {}, { configFile = CONFIG_FILE } = {}) {
  const job = resolveBuiltin(name)
  if (!job) throw new Error(`没有叫「${name}」的内置任务（可选：${Object.entries(BUILTIN).map(([k, v]) => `${v}/${k}`).join('、')}）`)
  return withLockSync(`${configFile}.lock`, () => {
    let cfg = {}
    if (fs.existsSync(configFile)) {
      try { cfg = JSON.parse(fs.readFileSync(configFile, 'utf8')) } catch (e) { throw new Error(`${configFile} 不是合法 JSON，没改（先修好它）：${e.message}`) }
      if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw new Error(`${configFile} 不是 JSON 对象，没改`)
    }
    cfg.jobs ||= {}
    cfg.jobs[job] ||= {}
    if (at != null) cfg.jobs[job].at = at
    if (weekends != null) cfg.jobs[job].weekends = weekends
    writeFileAtomic(configFile, JSON.stringify(cfg, null, 2) + '\n')
    return { job, ...loadConfig(configFile).jobs[job] }
  })
}

// "9:5" / "09:05" → "09:05"；不合法返回 null
export const normHM = (s) => { const m = String(s ?? '').trim().match(/^([01]?\d|2[0-3])[:：]([0-5]\d)$/); return m ? `${m[1].padStart(2, '0')}:${m[2]}` : null }

// ---------------- 列表 / 命令 ----------------
const STATUS = { ok: '成功', error: '失败', timeout: '超时', stopped: '已停止', shutdown: '被中断', skipped: '错过已跳过', 'card-failed': '卡片没发出' }
export const statusLabel = (s) => STATUS[s] || s || '—'

export function listText({ file = SCHEDULES_FILE, configFile = CONFIG_FILE, stateFile = STATE_FILE, now = Date.now() } = {}) {
  const { items } = loadSchedules(file)
  const jobs = loadConfig(configFile).jobs || {}
  const st = readJSON(stateFile, { jobs: {} })
  const own = items.map((it) => {
    const nx = it.enabled ? nextOf(it, now) : null
    return `- #${it.id} ⏰ ${it.title} · ${describeCron(it.cron)} · ${it.enabled ? `下次 ${nx ? stamp(nx) : '—'}` : '已暂停'}${it.lastRunAt ? ` · 上次 ${stamp(Date.parse(it.lastRunAt))} ${statusLabel(it.lastStatus)}` : it.lastStatus ? ` · ${statusLabel(it.lastStatus)}` : ''}`
  })
  const builtin = Object.entries(BUILTIN).filter(([k]) => jobs[k]?.at).map(([k, zh]) => {
    const c = jobs[k]
    let nx = null
    try { nx = nextRun(builtinCron(c), now) } catch {}
    const last = st.jobs?.[k]?.lastSuccessAt
    return `- ${zh}（${k}）· ${c.weekends === false ? '工作日' : '每天'} ${c.at} · 下次 ${nx ? stamp(nx) : '—'} · 内置${last ? ` · 上次成功 ${stamp(Date.parse(last))}` : ''}`
  })
  return [
    `**自定义（${items.length}）**`, ...(own.length ? own : ['- 还没有。在私聊里说"每周五 17:00 帮我…"就能建']),
    '', '**内置**（tick 每半小时一次，时间不在 :00/:30 的在之后最近的一次 tick 跑）', ...builtin,
    '', '`/cron pause|resume|rm|run <编号>`；`/cron set <内置任务> HH:MM` 或 `/cron set <内置任务> weekends on|off`（中文名可用：代码库日报、待办、日报、整理）',
  ].join('\n')
}

// /cron 与 her cron 共用（不含 add）。返回 { text, runId? }：run 只给出要跑的编号，由调用方决定怎么跑（守护进程直接跑；CLI 交给守护进程）
export function cronAction(args, { file = SCHEDULES_FILE, configFile = CONFIG_FILE, stateFile = STATE_FILE, now = Date.now() } = {}) {
  const [sub = 'list', ...rest] = (Array.isArray(args) ? args : String(args ?? '').trim().split(/\s+/)).filter(Boolean)
  const op = sub.toLowerCase()
  if (op === 'list' || op === 'ls') return { text: listText({ file, configFile, stateFile, now }) }
  if (['pause', 'resume', 'rm', 'run'].includes(op)) {
    const id = normId(rest[0])
    if (!id) return { text: `用法：/cron ${op} <编号>（编号见 /cron）` }
    if (op === 'rm') { const x = removeSchedule(id, file); return { text: x ? `已删除 #${x.id}「${x.title}」。` : `没有 #${id}。` } }
    if (op === 'run') { const x = findSchedule(loadSchedules(file), id); return x ? { text: `开始跑 #${x.id}「${x.title}」，结果见新的「⏰ ${x.title}」卡片。`, runId: x.id } : { text: `没有 #${id}。` } }
    const x = updateSchedule(id, (it) => { it.enabled = op === 'resume'; if (op === 'resume') it.lastSlotAt = isoLocal(new Date(now)) }, file) // 恢复时不补暂停期间错过的
    if (!x) return { text: `没有 #${id}。` }
    const nx = x.enabled ? nextOf(x, now) : null
    return { text: op === 'pause' ? `已暂停 #${x.id}「${x.title}」。` : `已恢复 #${x.id}「${x.title}」，下次 ${nx ? stamp(nx) : '—'}（暂停期间错过的不补）。` }
  }
  if (op === 'set') {
    const [name, a, b] = rest
    if (!name || !a) return { text: '用法：`/cron set <内置任务> HH:MM` 或 `/cron set <内置任务> weekends on|off`' }
    const opts = {}
    if (a.toLowerCase() === 'weekends') {
      const v = String(b ?? '').toLowerCase()
      if (!['on', 'off'].includes(v)) return { text: '`weekends` 后面要跟 on 或 off' }
      opts.weekends = v === 'on'
    } else {
      opts.at = normHM(a)
      if (!opts.at) return { text: `「${a}」不是 HH:MM` }
      if (b?.toLowerCase() === 'weekends') { const v = String(rest[3] ?? '').toLowerCase(); if (['on', 'off'].includes(v)) opts.weekends = v === 'on' }
    }
    const r = setBuiltin(name, opts, { configFile })
    const off = /:(00|30)$/.test(r.at) ? '' : `（tick 在 :00/:30 跑，实际约在 ${r.at} 之后最近的整点或半点）`
    return { text: `已改 ${BUILTIN[r.job]}（${r.job}）：${r.weekends === false ? '工作日' : '每天'} ${r.at}${off}。写入 ~/.her/config.json，下一次 tick 生效。` }
  }
  return { text: `不认识「${clip(sub, 20)}」。可用：/cron、/cron pause|resume|rm|run <编号>、/cron set <内置任务> HH:MM|weekends on|off` }
}

// 确认卡片的标题："⏰ <标题> · 每周五 17:00 · 下次 12-18 17:00"
export function confirmTitle(item, now = Date.now()) {
  const nx = nextOf(item, now)
  return `⏰ ${item.title} · ${describeCron(item.cron)} · 下次 ${nx ? stamp(nx) : '—'}`
}
export const UNDO_WORDS = ['撤销']
export const isUndoReply = (text) => UNDO_WORDS.includes(String(text ?? '').trim())

// her status 一行
export function statusLine({ file = SCHEDULES_FILE, now = Date.now() } = {}) {
  const { items } = loadSchedules(file)
  if (!items.length) return '定时任务：没有自定义的（飞书私聊里说"每周五 17:00 帮我…"，或 her cron add）'
  const up = upcoming(items, now)
  return `定时任务：自定义 ${items.length} 个（启用 ${items.filter((x) => x.enabled).length}）${up ? `，下一个 ⏰ ${up.item.title} ${stamp(up.at)}` : ''}（her cron list）`
}
