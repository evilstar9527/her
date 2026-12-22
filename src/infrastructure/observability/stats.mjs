// 飞书私聊每次运行的耗时记录（~/.her/chat/runs.jsonl，一行一次）：effort 试用一周后按 effort 比较（her chat stats / her status）。
import fs from 'node:fs'
import path from 'node:path'
import { STATE_DIR } from '../config.mjs'
import { log, localStamp } from '../util.mjs'

export const RUNS_FILE = path.join(STATE_DIR, 'chat', 'runs.jsonl')
const MAX_BYTES = 2 * 1024 * 1024
const KEEP_LINES = 5000

// res：runClaude 的结果。只记真正跑起来的（有 init 或有结果）
// shownMs：从收到 用户 的消息（定时任务：到点发卡片）到卡片上第一次出现正文（流式或最终结果）的毫秒数——用户 实际等的时间
export function runRecord(res, { at = Date.now(), effort = null, mode = null, thread = null, tb = false, shownMs = null } = {}) {
  return {
    at, effort: effort || 'default', mode, thread: thread ? String(thread).slice(-8) : null,
    ok: !res.stopReason && !res.spawnError && !!res.result && !res.result.isError,
    stop: res.stopReason || null,
    elapsedMs: res.elapsedMs ?? null, firstTextMs: res.firstTextMs ?? null, shownMs,
    turns: res.result?.numTurns ?? null, toolCalls: res.toolCalls ?? null,
    engine:res.provider==='codex'?'codex':'claude',cachedTokens:res.usage?.cached_input_tokens??null,
    costUsd: res.result?.costUsd ?? null, contextTokens: res.contextTokens ?? null, tb: !!tb,
  }
}

export function appendRun(rec, file = RUNS_FILE) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.appendFileSync(file, JSON.stringify(rec) + '\n', { mode: 0o600 })
    if (fs.statSync(file).size > MAX_BYTES) fs.writeFileSync(file, fs.readFileSync(file, 'utf8').trim().split('\n').slice(-KEEP_LINES).join('\n') + '\n')
  } catch (e) { log(`chat 记录运行耗时失败：${e.message}`) }
}

export function readRuns(file = RUNS_FILE) {
  let raw = ''
  try { raw = fs.readFileSync(file, 'utf8') } catch { return [] }
  return raw.split('\n').map((l) => { try { return JSON.parse(l) } catch { return null } }).filter((r) => r && typeof r.at === 'number')
}

export const median = (xs) => {
  const v = xs.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b)
  if (!v.length) return null
  const m = Math.floor(v.length / 2)
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2
}

// 最近 days 天、正常结束（ok）的运行按 effort 分组：次数、中位总耗时 / 首字时间 / 轮数 / 花费
export function summarize(runs, { days = 7, now = Date.now() } = {}) {
  const since = now - days * 86400000
  const groups = new Map()
  for (const r of runs) {
    if (r.at < since) continue
    const g = groups.get(r.effort) || { effort: r.effort, n: 0, failed: 0, rows: [] }
    if (r.ok) { g.n++; g.rows.push(r) } else g.failed++
    groups.set(r.effort, g)
  }
  const order = ['low', 'medium', 'high', 'default']
  return [...groups.values()].sort((a, b) => order.indexOf(a.effort) - order.indexOf(b.effort)).map(({ rows, ...g }) => ({
    ...g,
    elapsedMs: median(rows.map((r) => r.elapsedMs)), firstTextMs: median(rows.map((r) => r.firstTextMs)), shownMs: median(rows.map((r) => r.shownMs)),
    turns: median(rows.map((r) => r.turns)), costUsd: median(rows.map((r) => r.costUsd)),
  }))
}

const sec = (ms) => (ms == null ? '—' : `${(ms / 1000).toFixed(1)}s`)
export function formatStats(groups, { days = 7 } = {}) {
  if (!groups.length) return `飞书私聊近 ${days} 天没有运行记录。`
  return [`飞书私聊近 ${days} 天（正常结束的运行，中位数）：`,
    ...groups.map((g) => `  effort ${g.effort.padEnd(7)} ${String(g.n).padStart(3)} 次  总耗时 ${sec(g.elapsedMs).padStart(6)}  首字 ${sec(g.firstTextMs).padStart(6)}  卡片见字 ${sec(g.shownMs).padStart(6)}  轮数 ${g.turns ?? '—'}  花费 ${g.costUsd == null ? '—' : `$${g.costUsd.toFixed(3)}`}${g.failed ? `  （另有失败/终止 ${g.failed} 次）` : ''}`),
  ].join('\n')
}
export const statsLine = (groups) => (groups.length ? groups.map((g) => `${g.effort} ${g.n} 次 中位 ${sec(g.elapsedMs)} / 首字 ${sec(g.firstTextMs)}`).join('；') : '无记录')

// her chat stats [--days N]
export function chatStats(argv = [], { file = RUNS_FILE, now = Date.now() } = {}) {
  let days = 7
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--days') days = Number(argv[++i])
    else if (a.startsWith('--days=')) days = Number(a.slice(7))
    else throw new Error(`her chat stats 未知参数：${a}（可用 --days <天数>）`)
  }
  if (!(days > 0)) throw new Error('--days 需要正数')
  const runs = readRuns(file)
  const out = formatStats(summarize(runs, { days, now }), { days })
  const first = runs.find((r) => r.at >= now - days * 86400000)
  return `${out}${first ? `\n（最早一条 ${localStamp(first.at)}，记录在 ${file}）` : ''}`
}
