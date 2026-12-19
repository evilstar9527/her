// 一个时间窗内我的 Example-Org 工作会话（Claude / Codex）。只抽用户消息和助手最终文字（截断、脱敏），不整份塞给 LLM。
// 时间按每条记录的 timestamp（UTC）判断，mtime 只用来跳过窗口开始前就没再动过的文件。
// 范围：Example-Org / editor demo worktree 目录下的会话全收；家目录（~）下起的会话按内容判断：
// 消息和工具调用参数里 Alpha 关键词够多、且明显多于个人项目关键词才算。
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { config, CLAUDE_PROJECTS, CODEX_SESSIONS, RUN_DIR, HOME } from '../config.mjs'
import { dayStart, addDays, localDate, clip, oneLine, log, redact } from '../util.mjs'

const MAX_USER = 25
const MAX_FINAL = 10
const claudeDirRe = new RegExp(config.sessions.claudeDirPattern)
const codexCwdRe = new RegExp(config.sessions.codexCwdPattern)
const workRe = new RegExp(config.sessions.workPattern, 'gi')
const privateRe = new RegExp(config.sessions.privatePattern, 'gi')
export const HOME_DIR = HOME.replace(/[^A-Za-z0-9]/g, '-') // ~/.claude/projects 下家目录会话的目录名
export const isHomeDir = (name) => name === HOME_DIR
const countRe = (re, s) => (String(s).match(re) || []).length
export const hitsOf = (s) => ({ w: countRe(workRe, s), p: countRe(privateRe, s) })
// 家目录会话的内容判定（纯函数）：Alpha 关键词 ≥ minHits，且是个人项目关键词的 2 倍以上
export const isWorkByContent = ({ w, p }, minHits = config.sessions.minWorkHits) => w >= minHits && w > 2 * p

export const claudeDirMatches = (name) => claudeDirRe.test(name)
export const isExampleOrgCwd = (cwd) => !!cwd && codexCwdRe.test(cwd) && !isOwnRun(cwd)
export const isOwnRun = (cwd) => !!cwd && (cwd === RUN_DIR || cwd.startsWith(RUN_DIR + path.sep))
export const inRange = (ts, from, to) => { const t = Date.parse(ts); return t >= from.getTime() && t < to.getTime() }
export const inDay = (ts, date) => inRange(ts, dayStart(date), dayStart(addDays(date, 1)))

// 去掉粘贴块、系统提醒之类的噪音；以 < 开头的整条（命令输出、system-reminder）视为非人类输入
const NOISE_START = /^(<|Base directory for this skill|# AGENTS\.md|# Files mentioned by the user|\[Request interrupted|Caveat:)/
// her chat 回复推送卡片时 prompt 开头是整张卡片（<PUSH_xxx>…</PUSH_xxx>），只留卡片标题，免得截断后丢了用户真正说的话
const pushStub = (_, _tag, body) => `[回复推送：${clip(oneLine(String(body).trim().split('\n')[0]), 60)}]`
export function humanText(text) {
  const t = String(text ?? '').replace(/<pasted_content[^>]*>[\s\S]*?<\/pasted_content>/g, '[粘贴内容]')
    .replace(/用户在回复这条推送[^\n]*\n<(PUSH_[0-9a-f]+)>([\s\S]*?)<\/\1>(?:\s*用户的消息：)?/g, pushStub).trim()
  if (!t || NOISE_START.test(t)) return null
  return redact(clip(oneLine(t), 400))
}

const blocksText = (content, type) => (typeof content === 'string' ? content : (content || []).filter((c) => c.type === type).map((c) => c.text).join('\n'))

// 一条 Claude jsonl 记录 → 事件（纯函数）。hits：这条记录里人类消息/助手文字/工具调用参数中的关键词计数（不含工具结果和注入的上下文）
export function claudeEvent(j) {
  if (j.isSidechain) return null
  if (j.type === 'user' && !j.isMeta) {
    const c = j.message?.content
    if (Array.isArray(c) && c.some((x) => x.type === 'tool_result')) return null
    if (j.origin && j.origin.kind !== 'human') return null
    const raw = blocksText(c, 'text')
    const text = humanText(raw)
    return text ? { kind: 'user', ts: j.timestamp, text, cwd: j.cwd, branch: j.gitBranch, hits: hitsOf(raw) } : null
  }
  if (j.type === 'assistant') {
    const content = Array.isArray(j.message?.content) ? j.message.content : []
    const text = blocksText(content, 'text').trim()
    const tools = content.filter((c) => c.type === 'tool_use').map((c) => JSON.stringify(c.input ?? '')).join('\n')
    const hits = hitsOf(`${text}\n${tools}`)
    if (j.message?.stop_reason === 'end_turn' && text) return { kind: 'final', ts: j.timestamp, text: redact(clip(text, 700)), cwd: j.cwd, hits }
    return hits.w || hits.p ? { kind: 'hits', ts: j.timestamp, cwd: j.cwd, hits } : null
  }
  if (j.type === 'pr-link' && j.prUrl) return { kind: 'pr', ts: j.timestamp, url: j.prUrl }
  if (j.type === 'ai-title' && j.aiTitle) return { kind: 'title', text: redact(j.aiTitle) }
  return null
}

// 一条 Codex rollout 记录 → 事件（纯函数）；cwd 由 session_meta / turn_context 给出
export function codexEvent(j) {
  const p = j.payload || {}
  if (j.type === 'session_meta' || j.type === 'turn_context') return p.cwd ? { kind: 'cwd', cwd: p.cwd } : null
  if (j.type !== 'response_item' || p.type !== 'message') return null
  if (p.role === 'user') {
    const text = humanText((p.content || []).filter((c) => c.type === 'input_text').map((c) => c.text).join('\n'))
    return text ? { kind: 'user', ts: j.timestamp, text } : null
  }
  if (p.role === 'assistant') {
    const text = (p.content || []).filter((c) => c.type === 'output_text').map((c) => c.text).join('\n').trim()
    return text ? { kind: 'final', ts: j.timestamp, text: redact(clip(text, 700)) } : null
  }
  return null
}

// 把事件流按时间窗过滤、聚合成一个会话摘要（纯函数）。meta.byContent：家目录会话，需要按内容判定是不是 Example-Org 工作
export function summarize(events, { from, to }, meta) {
  let cwd = meta.cwd
  let title = null
  const s = { ...meta, user: [], finals: [], prs: new Set(), start: null, end: null }
  const hits = { w: 0, p: 0 }
  for (const e of events) {
    if (e.kind === 'cwd') { cwd = e.cwd; continue }
    if (e.kind === 'title') { title = e.text; continue }
    if (e.cwd) cwd = e.cwd
    if (!e.ts || !inRange(e.ts, from, to)) continue
    if (meta.tool === 'codex' && !isExampleOrgCwd(cwd)) continue
    if (isOwnRun(cwd)) continue
    if (e.hits) { hits.w += e.hits.w; hits.p += e.hits.p }
    if (e.kind === 'hits') continue
    if (e.kind === 'user') { s.user.push(e.text); if (e.branch) s.branch = e.branch }
    if (e.kind === 'final') s.finals.push(e.text)
    if (e.kind === 'pr') s.prs.add(e.url)
    s.workCwd ||= cwd // 以第一次在窗口内活动时的目录为准
    s.start ||= e.ts
    s.end = e.ts
  }
  if (!s.user.length && !s.finals.length) return null
  if (meta.byContent && !isWorkByContent(hits)) return null
  return {
    tool: s.tool, id: s.id, cwd: s.workCwd, project: meta.byContent ? 'Example-Org（家目录会话）' : projectOf(s.workCwd), branch: s.branch || null, title, start: s.start, end: s.end,
    byContent: !!meta.byContent, hits,
    userMessages: s.user.length, user: s.user.slice(0, MAX_USER), finals: s.finals.slice(-MAX_FINAL), prs: [...s.prs],
  }
}

export function projectOf(cwd = '') {
  const m = cwd.match(/Example-Org\/([^/]+)/) || cwd.match(/\.editor\/worktrees\/(demo[-_][a-z]+)/i)
  return m ? m[1].replace(/-/g, '_') : path.basename(cwd || '?')
}

export async function readEvents(file, toEvent) {
  const events = []
  const rl = readline.createInterface({ input: fs.createReadStream(file, 'utf8'), crlfDelay: Infinity })
  for await (const line of rl) {
    if (!line || line.length > 2_000_000) continue // 超大的行几乎都是工具结果/附件
    if (!/"type":"(user|assistant|pr-link|ai-title|session_meta|turn_context|response_item)"/.test(line)) continue
    if (line.includes('"isSidechain":true')) continue
    try { const e = toEvent(JSON.parse(line)); if (e) events.push(e) } catch {}
  }
  return events
}

const listDir = (d) => { try { return fs.readdirSync(d) } catch { return [] } } // 有的项目目录是断掉的软链接
const touchedSince = (f, t) => { try { return fs.statSync(f).mtimeMs >= t } catch { return false } }

// from/to 是 Date
export async function sessionActivity({ from, to }, { claudeRoot = CLAUDE_PROJECTS, codexRoot = CODEX_SESSIONS } = {}) {
  const since = from.getTime()
  const out = []
  for (const dir of listDir(claudeRoot)) {
    const byContent = isHomeDir(dir)
    if (!byContent && !claudeDirMatches(dir)) continue
    for (const f of listDir(path.join(claudeRoot, dir)).filter((f) => f.endsWith('.jsonl'))) {
      const file = path.join(claudeRoot, dir, f)
      if (!touchedSince(file, since)) continue
      const s = summarize(await readEvents(file, claudeEvent), { from, to }, { tool: 'claude', id: f.replace(/\.jsonl$/, ''), cwd: null, byContent })
      if (s) out.push(s)
    }
  }
  // Codex 按会话开始日期分目录，跨天会话可能在前一天的目录里
  const days = []
  for (let d = addDays(localDate(from), -1); d <= localDate(new Date(to.getTime() - 1)); d = addDays(d, 1)) days.push(d)
  for (const d of days) {
    const dir = path.join(codexRoot, ...d.split('-'))
    for (const f of listDir(dir).filter((f) => f.endsWith('.jsonl'))) {
      const file = path.join(dir, f)
      if (!touchedSince(file, since)) continue
      const s = summarize(await readEvents(file, codexEvent), { from, to }, { tool: 'codex', id: f.replace(/^rollout-|\.jsonl$/g, ''), cwd: null })
      if (s) out.push(s)
    }
  }
  out.sort((a, b) => a.start.localeCompare(b.start))
  log(`sessions ${localDate(from)}..${localDate(to)}: ${out.length} 个 Example-Org 会话（家目录 ${out.filter((s) => s.byContent).length} 个）`)
  return out
}

// Companion 的主动性信号用（便宜：不解析 JSON、不调模型）：时间窗内终端（Claude）人类消息和 Codex 用户消息的时间戳，以及会话文件最近的写入时间。
// her 自己的 claude -p 不落盘；her chat 起的会话就是 用户 在飞书里发的消息，照样算活跃。
const OWN_RUN_DIR = RUN_DIR.replace(/[^A-Za-z0-9]/g, '-')
const TS_RE = /"timestamp":"([^"]+)"/
async function lineTimes(file, keep, since, until, out) {
  const rl = readline.createInterface({ input: fs.createReadStream(file, 'utf8'), crlfDelay: Infinity })
  for await (const line of rl) {
    if (!keep(line)) continue
    const t = Date.parse(line.match(TS_RE)?.[1] || '')
    if (t >= since && t < until) out.push(t)
  }
}
// 只算交互式会话里人发的消息：claude -p、Agent SDK、workflow 子代理等（entrypoint 不在 handoff.entrypoints）半夜自己跑，不代表 用户 醒着
const EP_RE = /"entrypoint":"([^"]+)"/
const interactive = (l) => { const ep = l.match(EP_RE)?.[1]; return !ep || (config.handoff?.entrypoints || ['cli']).includes(ep) }
const claudeHuman = (l) => l.includes('"type":"user"') && !l.includes('"tool_result"') && !l.includes('"isSidechain":true') && !l.includes('"isMeta":true') && interactive(l)
const codexUser = (l) => l.includes('"type":"response_item"') && l.includes('"role":"user"')
export async function activityTimestamps({ from, to }, { claudeRoot = CLAUDE_PROJECTS, codexRoot = CODEX_SESSIONS } = {}) {
  const since = from.getTime()
  const until = to.getTime()
  const times = []
  let lastWriteAt = 0
  const visit = async (file, keep) => {
    let st
    try { st = fs.statSync(file) } catch { return }
    if (st.mtimeMs < since) return
    lastWriteAt = Math.max(lastWriteAt, Math.min(st.mtimeMs, until))
    try { await lineTimes(file, keep, since, until, times) } catch {}
  }
  for (const dir of listDir(claudeRoot)) {
    if (dir === OWN_RUN_DIR || dir.startsWith(`${OWN_RUN_DIR}-`)) continue
    for (const f of listDir(path.join(claudeRoot, dir)).filter((f) => f.endsWith('.jsonl'))) await visit(path.join(claudeRoot, dir, f), claudeHuman)
  }
  for (let d = addDays(localDate(from), -1); d <= localDate(new Date(until - 1)); d = addDays(d, 1)) {
    const dir = path.join(codexRoot, ...d.split('-'))
    for (const f of listDir(dir).filter((f) => f.endsWith('.jsonl'))) await visit(path.join(dir, f), codexUser)
  }
  return { times: times.sort((a, b) => a - b), lastWriteAt: lastWriteAt || null }
}
