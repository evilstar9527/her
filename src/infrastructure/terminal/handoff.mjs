// 会话交接摘要（公共）：任意 Claude / Codex 会话 → 小模型 3-8 条要点 → journal 某段的一个小节 → git commit。
//   her chat 关闭话题时写「## 私聊会话」（memory/work-context.mjs）；
//   her handoff（终端 SessionEnd hook）和 sweepHandoffs（tick 每 30 分钟：闲置 ≥20 分钟的 Claude Code / Codex 会话增量交接）写「## 会话」，
//   幂等记录在 ~/.her/handoffs.json。
// 幂等：小节标题由会话 id + 时间范围决定，标题已存在就直接读回，不再调模型、不重复写。
import fs from 'node:fs'
import path from 'node:path'
import { config, BRAIN, CLAUDE_PROJECTS, CODEX_SESSIONS, STATE_DIR, HOME } from '../config.mjs'
import { readBrain, getSection, appendJournalSubsection, commitBrain, withBrainLock } from '../../memory/brain.mjs'
import { readEvents, claudeEvent, codexEvent, isOwnRun, projectOf } from './sessions.mjs'
import { ask } from '../models/gateway.mjs'
import { acquireLock } from '../scheduler/state.mjs'
import { GIVE_UP_MS, canRetry, noteFailure } from '../retry.mjs'
import { localDate, localHM, localStamp, isoLocal, addDays, keepHeadTail, log, readJSON, writeFileAtomic, redact } from '../util.mjs'

export const TRANSCRIPT_MAX = 15000
export const SESSION_HEADING = '会话'
export const CHAT_HEADING = '私聊会话'
export const REGISTRY = path.join(STATE_DIR, 'handoffs.json')
export const SOURCE_LABEL = { terminal: '终端', feishu: '飞书', codex: 'Codex' }

// ---------------- 读会话 ----------------
export const projectDirName = (cwd) => String(cwd).replace(/[^A-Za-z0-9]/g, '-') // 与 Claude Code 编码 cwd 的方式一致

export function findTranscript(sessionId, cwd, projectsRoot = CLAUDE_PROJECTS) {
  const direct = path.join(projectsRoot, projectDirName(cwd), `${sessionId}.jsonl`)
  if (fs.existsSync(direct)) return direct
  let dirs = []
  try { dirs = fs.readdirSync(projectsRoot) } catch {}
  for (const d of dirs) { const f = path.join(projectsRoot, d, `${sessionId}.jsonl`); if (fs.existsSync(f)) return f }
  return null
}

// 用户消息 + 助手最终文字（解析方式同 sessions.mjs，已截断、脱敏）。after：只要这个时刻之后的（追加"续"小节用）
export async function readSession(file, { tool = 'claude', after = null } = {}) {
  const events = await readEvents(file, tool === 'codex' ? codexEvent : claudeEvent)
  let cwd = null
  const turns = []
  for (const e of events) {
    if (e.cwd && !cwd) cwd = e.cwd
    if (e.kind !== 'user' && e.kind !== 'final') continue
    if (after && e.ts && Date.parse(e.ts) <= Date.parse(after)) continue
    turns.push(e)
  }
  const stamped = turns.filter((e) => e.ts)
  return {
    cwd, turns,
    userCount: turns.filter((e) => e.kind === 'user').length,
    chars: turns.reduce((n, e) => n + e.text.length, 0),
    start: stamped[0]?.ts || null,
    end: stamped.at(-1)?.ts || null,
  }
}

// claude 会话记录的轮次 + Claude 中转故障期间 GPT 代答的几轮（飞书话题的 gptTurns：{ at, user, reply }）→ 按时间合并。
// 去掉 claude 合成的 "API Error: …"；用户那句已在会话记录里（失败的那次 claude 运行写进去了）就不重复
export function withGptTurns(turns = [], gptTurns = []) {
  const base = turns.filter((e) => !(e.kind !== 'user' && /^API Error\b/.test(e.text || '')))
  if (!gptTurns?.length) return base
  const have = new Set(base.filter((e) => e.kind === 'user').map((e) => String(e.text).trim()))
  const extra = []
  for (const g of gptTurns) {
    const ts = new Date(g.at || 0).toISOString()
    if (g.user && !have.has(String(g.user).trim())) extra.push({ kind: 'user', text: g.user, ts, gpt: true })
    if (g.reply) extra.push({ kind: 'final', text: `（GPT 代答）${g.reply}`, ts, gpt: true })
  }
  // 稳定排序：没有时间戳的保持原位（排在同组前面）
  return [...base, ...extra].map((e, i) => ({ e, i, t: e.ts ? Date.parse(e.ts) : -Infinity })).sort((a, b) => (a.t - b.t) || (a.i - b.i)).map((x) => x.e)
}

// 交给模型的材料：超长时保留开头 1/3 和结尾 2/3
export const materialOf = (turns, max = TRANSCRIPT_MAX) => keepHeadTail(turns.map((e) => `${e.kind === 'user' ? '我' : '助手'}：${e.text}`).join('\n'), max)

export async function readTranscript(file, max = TRANSCRIPT_MAX) {
  return materialOf((await readSession(file)).turns, max)
}

// 短会话（寒暄、试一下）不值得写：用户消息不到 2 条且总字数不到 300
export const isShortSession = (s) => s.userCount < 2 && s.chars < 300

export const span = (a, b) => (localDate(a) === localDate(b) ? `${localStamp(a)}–${localHM(b)}` : `${localStamp(a)}–${localStamp(b)}`)

// ---------------- 写摘要 ----------------
// journal/<date>.md 的「## heading」里标题为 title 的小节（幂等用）；没有返回 null
export function findSubsection(date, heading, title, root = BRAIN) {
  const sec = getSection(readBrain(`journal/${date}.md`, root), heading)
  const sub = sec.split(/^(?=### )/m).map((x) => x.trim()).find((x) => x.split('\n')[0].trim() === title.trim())
  return sub ? { text: sub, summary: sub.split('\n').slice(1).join('\n').trim() } : null
}

export const summaryPrompt = (what, material) => `下面是我（用户）${what}的摘录（"我"是我发的消息，"助手"是它的阶段性结论）。
用 3-8 条中文要点总结，给之后的会话做交接：做了什么、得出的结论/当前状态、未完成的事项（写清下一步）。只写材料里有的，不要推测；用第一人称"我"指代我（不要用"你"）；只输出要点列表，每条一行，以 "- " 开头。

${material}`

// 材料 → 要点 → 追加到 journal/<date>.md 的「## heading」→ git commit。标题已存在则直接返回已有内容。失败抛错
export async function writeHandoff({ date, heading, title, what, material, commitMsg }, { root = BRAIN, askFn = ask, timeoutMs = (config.chat.handoffTimeoutSec || 90) * 1000 } = {}) {
  const existing = findSubsection(date, heading, title, root)
  if(existing&&!existing.summary)throw Error('交接记录为空，保留待交接内容')
  if (existing) return { date, summary: existing.summary, text: existing.text, reused: true }
  if(material.length>TRANSCRIPT_MAX){
    const pieces=[]
    let offset=0
    while(offset<material.length){
      let end=Math.min(material.length,offset+TRANSCRIPT_MAX)
      if(end<material.length){
        const line=material.lastIndexOf('\n',end-1)
        if(line>offset+TRANSCRIPT_MAX/2)end=line+1
        if(/[\uD800-\uDBFF]/.test(material[end-1]))end--
      }
      const part=await writeHandoff({date,heading,title:title+' · 分段 '+(pieces.length+1),what,
        material:material.slice(offset,end),commitMsg},{root,askFn,timeoutMs})
      pieces.push(part.summary)
      offset=end
    }
    // Full partial results are already durable, so a failed merge can resume.
    material=pieces.map(s=>s.slice(0,Math.floor((TRANSCRIPT_MAX-pieces.length)/pieces.length))).join('\n')
  }
  const answer = await askFn(summaryPrompt(what, material), { model: config.llm.small, timeoutMs, tries: 1 })
  const summary = typeof answer==='string'?redact(answer.trim()):''
  if (!summary) throw new Error('模型没有返回摘要')
  const file = await withBrainLock(() => appendJournalSubsection(date, heading, title, summary, root), root)
  const stored=findSubsection(date,heading,title,root)
  if(!stored?.summary)throw Error('交接写入后无法读回')
  await commitBrain([file], commitMsg, root).catch((e) => log(`交接摘要：brain git 提交失败：${e.message}`))
  return { date, file, summary: redact(stored.summary), text: redact(stored.text) }
}

// ---------------- her handoff ----------------
// 会话记录开头里第一个 entrypoint 字段（Claude Code 每条消息都带：cli / sdk-cli / sdk-ts / claude-vscode …）；读不到返回 null
export function transcriptEntrypoint(file, bytes = 65536) {
  let fd
  try {
    fd = fs.openSync(file, 'r')
    const buf = Buffer.alloc(bytes)
    const n = fs.readSync(fd, buf, 0, bytes, 0)
    return buf.subarray(0, n).toString('utf8').match(/"entrypoint":"([^"]+)"/)?.[1] || null
  } catch { return null } finally { if (fd != null) fs.closeSync(fd) }
}

// 不写的会话：her 自己的运行（her chat 起的 claude：HER_CHAT=1，chat 关闭话题时自己交接；llm.mjs 起的：HER_JOB=1；cwd 在 run 目录下）；
// 非交互会话（claude -p、Agent SDK、其他工具/agent 起的：entrypoint 不在 config.handoff.entrypoints 里）；临时目录里的会话（excludeCwdPattern）
export function excluded({ cwd, env = process.env, entrypoint = null, cfg = config.handoff || {} } = {}) {
  if (env.HER_CHAT === '1') return 'her chat 自己的会话'
  if (env.HER_JOB === '1') return 'her 任务'
  if (isOwnRun(cwd)) return 'her 运行目录'
  const ep = entrypoint || env.CLAUDE_CODE_ENTRYPOINT
  if (ep && Array.isArray(cfg.entrypoints) && !cfg.entrypoints.includes(ep)) return `非交互会话（entrypoint ${ep}）`
  if (cwd && cfg.excludeCwdPattern && new RegExp(cfg.excludeCwdPattern).test(cwd)) return '临时目录里的会话'
  return null
}

export const projectLabel = (cwd) => (!cwd ? '?' : cwd === HOME ? '~' : projectOf(cwd))

// handoffs.json 的锁只在读写登记表时持有（毫秒级），不跨模型调用：同时结束的多个会话并行写摘要，不会排队到超时
async function withRegistryLock(fn, registry, { waitMs = 60000 } = {}) {
  const lockFile = `${registry}.lock`
  let release = null
  for (const t0 = Date.now(); !(release = acquireLock(lockFile)); ) {
    if (Date.now() - t0 > waitMs) throw new Error(`等 ${lockFile} 超时`)
    await new Promise((r) => setTimeout(r, 100))
  }
  try { return await fn() } finally { release() }
}
const CLAIM_TTL_MS = 15 * 60000
const alive = (pid) => { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }
const claimLive = (c) => !!c && Date.now() - (c.at || 0) < CLAIM_TTL_MS && alive(c.pid)
const writeRegistry = (registry, reg) => writeFileAtomic(registry, JSON.stringify(reg, null, 2) + '\n')

// 一个会话写成 journal 当天「## 会话」的一小节。返回 { status: 'excluded'|'unchanged'|'busy'|'short'|'empty'|'done', ... }。
// 幂等：handoffs.json 记 sessionId → { size, end, parts }；文件没变不处理，变大了只总结 end 之后的部分（标"续"）。
// 并发：持锁认领（claim），放锁后读会话、调模型、写 journal，再持锁落结果；另一个进程正在处理同一会话 → busy（之后的 hook / sweep 补做）。
// 失败时撤销认领、抛错，下次（再结束一次或 tick 的 sweepHandoffs 补做）重来
export async function handoffSession({ transcript, session, cwd = null, source = 'terminal', tool = 'claude' }, {
  env = process.env, root = BRAIN, registry = REGISTRY, askFn = ask, now = new Date(), timeoutMs, cfg = config.handoff || {},
} = {}) {
  if (!transcript || !session) throw new Error('需要 --transcript 和 --session')
  const why = excluded({ cwd, env, cfg }) || (tool === 'claude' ? excluded({ entrypoint: transcriptEntrypoint(transcript), env: {}, cfg }) : null)
  if (why) return { status: 'excluded', reason: why }
  const size = fs.statSync(transcript).size
  const claimed = await withRegistryLock(() => {
    const reg = readJSON(registry, {})
    const { claim, ...prev } = reg[session] || {}
    const had = !!reg[session] && Object.keys(prev).length > 0
    if (had && size <= (prev.size || 0)) return { status: 'unchanged' }
    if (claimLive(claim)) return { status: 'busy' }
    reg[session] = { ...prev, claim: { pid: process.pid, at: Date.now() } }
    writeRegistry(registry, reg)
    return { prev: had ? prev : null }
  }, registry)
  if (claimed.status) return claimed
  const prev = claimed.prev
  // 落结果（o 为 null = 失败，撤销认领、恢复原记录）
  const settle = (o) => withRegistryLock(() => {
    const reg = readJSON(registry, {})
    if (o) { const { fail, excluded: _x, ...base } = prev || {}; reg[session] = { ...base, size, source, at: isoLocal(now), ...o } } // 成功：清掉 sweep 记的失败
    else if (prev) reg[session] = prev
    else delete reg[session]
    writeRegistry(registry, reg)
  }, registry)
  try {
    const s = await readSession(transcript, { tool, after: prev?.end || null })
    const dir = cwd || s.cwd
    const why2 = excluded({ cwd: dir, env, cfg })
    if (why2) { await settle(null); return { status: 'excluded', reason: why2 } }
    if (!s.turns.length || !s.start) { await settle({ cwd: dir }); return { status: 'empty' } }
    if (isShortSession(s)) { await settle({ cwd: dir }); return { status: 'short' } } // end 不前移：下次连同新内容一起看
    const label = SOURCE_LABEL[source] || source
    const cont = (prev?.parts || 0) > 0
    const title = `### ${label} · ${projectLabel(dir)} · ${String(session).slice(0, 8)} · ${span(new Date(s.start), new Date(s.end))}${cont ? '（续）' : ''}`
    const r = await writeHandoff({
      date: localDate(new Date(s.start)), heading: SESSION_HEADING, title,
      what: `在${label}（${dir || '?'}）里和 ${tool === 'codex' ? 'Codex' : 'Claude Code'} 的一个工作会话${cont ? '（接着之前的部分）' : ''}`,
      material: materialOf(s.turns), commitMsg: `her handoff ${label} ${String(session).slice(0, 8)}`,
    }, { root, askFn, ...(timeoutMs ? { timeoutMs } : {}) })
    await settle({ cwd: dir, end: s.end, parts: (prev?.parts || 0) + 1 })
    log(`handoff：${label} 会话 ${String(session).slice(0, 8)} → journal/${r.date}.md「## ${SESSION_HEADING}」${r.reused ? '（已存在）' : ''}`)
    return { status: 'done', ...r, title }
  } catch (e) {
    await settle(null).catch(() => {})
    throw e
  }
}

export const handoffDone = (session, registry = REGISTRY) => !!readJSON(registry, {})[session]

// ---------------- 增量交接（tick）----------------
// 2026-12-14 审查：两天 ~86 个会话只写出 2 条交接——交接全靠 SessionEnd（会话一直开着、窗口直接关、被杀都不触发），
// 每晚 distill 的回填又从没成功过。现在 tick worker 每 30 分钟扫一遍：闲置 ≥ handoff.idleMin 分钟、比登记表新的 Claude Code / Codex 会话
// → handoffSession（只总结上次之后的部分，标"续"）。SessionEnd 仍是快速路径。
// 每次最多写 sweepMax 个、墙钟 sweepBudgetMin 分钟；最后活动超过 48 小时的不再看（按时间放弃）；单个会话失败按退避重试（登记表 fail），断网整体停下
export const SWEEP_RETRY = { baseMs: 25 * 60000, maxMs: 8 * 3600000 }
const codexSession = (file) => { const base = path.basename(file, '.jsonl'); return base.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)?.[0] || base.replace(/^rollout-/, '') }

// 候选（纯读文件系统）：[{ file, session, source, tool, mtime, size }]，最久没动的在前
export function sweepCandidates({ now = Date.now(), projectsRoot = CLAUDE_PROJECTS, codexRoot = CODEX_SESSIONS, reg = {}, idleMs = 20 * 60000, giveUpMs = GIVE_UP_MS } = {}) {
  const ls = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }) } catch { return [] } }
  const out = []
  const consider = (file, session, source, tool) => {
    let st
    try { st = fs.statSync(file) } catch { return }
    if (now - st.mtimeMs < idleMs || now - st.mtimeMs > giveUpMs) return // 还在用 / 太久没动（放弃）
    const r = reg[session]
    if (r && st.size <= (r.size || 0)) return
    if (!canRetry(r?.fail, now, SWEEP_RETRY)) return
    out.push({ file, session, source, tool, mtime: st.mtimeMs, size: st.size })
  }
  // Claude Code：~/.claude/projects/<编码后的 cwd>/<sid>.jsonl（不进子目录：subagents 不算）
  for (const d of ls(projectsRoot).filter((e) => e.isDirectory())) {
    for (const f of ls(path.join(projectsRoot, d.name))) if (f.isFile() && /^[A-Za-z0-9_-]+\.jsonl$/.test(f.name)) consider(path.join(projectsRoot, d.name, f.name), f.name.slice(0, -6), 'terminal', 'claude')
  }
  // Codex：~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl，按会话开始日期分目录：看 48 小时窗口覆盖到的几天
  const days = Math.ceil(giveUpMs / 86400000) + 1
  for (let i = 0; i < days; i++) {
    const dir = path.join(codexRoot, ...addDays(localDate(new Date(now)), -i).split('-'))
    for (const f of ls(dir)) if (f.isFile() && /^rollout-.*\.jsonl$/.test(f.name)) consider(path.join(dir, f.name), codexSession(f.name), 'codex', 'codex')
  }
  return out.sort((a, b) => a.mtime - b.mtime)
}

// 跑一遍。返回 { candidates, done, skipped, failed, deferred, network? }；dryRun 只数候选
export async function sweepHandoffs({ now = Date.now(), projectsRoot = CLAUDE_PROJECTS, codexRoot = CODEX_SESSIONS, registry = REGISTRY, root = BRAIN, askFn = ask,
  cfg = config.handoff || {}, clock = Date.now, dryRun = false } = {}) {
  const cands = sweepCandidates({ now, projectsRoot, codexRoot, reg: readJSON(registry, {}), idleMs: (cfg.idleMin ?? 20) * 60000 })
  const stats = { candidates: cands.length, done: 0, skipped: 0, failed: 0, deferred: 0 }
  if (dryRun) return stats
  const max = cfg.sweepMax ?? 6
  const deadline = clock() + (cfg.sweepBudgetMin ?? 10) * 60000
  const mark = (session, patch) => withRegistryLock(() => { const reg = readJSON(registry, {}); reg[session] = { ...(reg[session] || {}), ...patch }; writeRegistry(registry, reg) }, registry)
  for (const [i, c] of cands.entries()) {
    if (stats.done + stats.failed >= max || clock() > deadline) { stats.deferred = cands.length - i; break } // 下次 tick 接着做（候选按登记表现算，不用另记）
    try {
      const r = await handoffSession({ transcript: c.file, session: c.session, source: c.source, tool: c.tool }, { env: {}, root, registry, askFn, now: new Date(now) })
      if (r.status === 'done') stats.done++
      else stats.skipped++
      // 排除的会话也登记大小：之后没变就不再读（her chat / 非交互会话很多）
      if (r.status === 'excluded') await mark(c.session, { size: c.size, excluded: r.reason, at: isoLocal(new Date(now)) })
    } catch (e) {
      if (e.network) { stats.deferred = cands.length - i; stats.network = true; break } // 断网：不记失败，联网后下次 tick 再来
      stats.failed++
      const prev = readJSON(registry, {})[c.session]?.fail
      await mark(c.session, { fail: noteFailure(prev, now) }).catch(() => {})
      log(`handoff sweep：${SOURCE_LABEL[c.source]} 会话 ${c.session.slice(0, 8)} 失败：${redact(e.message)}`)
    }
  }
  if (stats.done || stats.failed || stats.network) log(`handoff sweep：候选 ${stats.candidates}，写了 ${stats.done}${stats.failed ? `，失败 ${stats.failed}` : ''}${stats.deferred ? `，留到下次 ${stats.deferred}` : ''}${stats.network ? '（网络不可用）' : ''}`)
  return stats
}
