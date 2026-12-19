// 主动引擎的 activity 来源：用户 自己的活跃信号 → "主动关心"事件（原来 her tick 里的 companionTick）。
// 每 companion.proactive.checkMin（30）分钟检查一次（水位线 = 上次检查时间）；先用 careCheck 乐观预检（假设他还在活跃也发不了就不收集信号），
// 过了才便宜地收集信号（jsonl 时间戳、journal、状态文件、.git/logs/HEAD mtime，不调 LLM），生成一个 synthetic 事件：
// { id: activity:<t>, source: 'activity', care: true, mode: 'normal' | 'sleep', activeRecently, sig }。之后和其他事件走同一条流水线
// （规则 → 限流 decideDelivery → Companion 合成 → 预留 → 发送），活跃来源不分诊（百炼只看外部消息）。
import fs from 'node:fs'
import path from 'node:path'
import { config, BRAIN, CLAUDE_PROJECTS, CODEX_SESSIONS } from '../../infrastructure/config.mjs'
import { readBrain, getSection } from '../../memory/brain.mjs'
import { activityTimestamps } from '../../infrastructure/terminal/sessions.mjs'
import { CHAT_DIR } from '../../tasks/thread-state.mjs'
import { importantUnreadCount } from '../../tools/mail/index.mjs'
import { localDate, localHM, addDays, dayStart, clip, oneLine, readJSON, redact } from '../../infrastructure/util.mjs'
import { careCheck, inQuiet } from '../initiative/rules.mjs'

const H = 3600000
const MIN = 60000

// 时间戳 → 今天的活跃、最近几晚最后活跃时刻（凌晨算前一晚）、连续熬夜（01:00 以后）晚数。纯函数
export function summarizeActivity(times, now) {
  const today = localDate(now)
  const todays = times.filter((t) => localDate(new Date(t)) === today)
  const hours = new Set(todays.map((t) => localHM(new Date(t)).slice(0, 2)))
  const base = localHM(now) < '06:00' ? addDays(today, -1) : today
  const nights = []
  for (let i = 0; i < 4; i++) {
    const d = addDays(base, -i)
    const from = dayStart(d).getTime() + 18 * H
    const to = dayStart(addDays(d, 1)).getTime() + 6 * H
    const lateAt = dayStart(addDays(d, 1)).getTime() + 1 * H
    const inNight = times.filter((t) => t >= from && t < to)
    const last = inNight.length ? inNight.at(-1) : null
    nights.push({ date: d, last, late: last != null && last >= lateAt, pending: now.getTime() < lateAt }) // pending：还没到这一夜的 01:00
  }
  let lateStreak = 0
  for (const n of nights.filter((n, i) => !(i === 0 && n.pending && !n.late))) { if (!n.late) break; lateStreak++ }
  return { today: { count: todays.length, first: todays[0] ?? null, last: todays.at(-1) ?? null, hours: hours.size }, nights, lateStreak, lastAt: times.at(-1) ?? null }
}

// 今天 journal 里和"人"有关的线索：Todo（P0）、代码库变化首行、日报草稿（含发版/故障关键词的行优先）
export function journalSignals(md) {
  if (!md?.trim()) return ''
  const out = []
  const todo = getSection(md, 'Todo')
  if (todo) {
    const items = (todo.match(/^\s*- \[ \]/gm) || []).length
    const p0Titles = []
    let inP0 = false
    for (const l of todo.split('\n')) { if (/^#+\s/.test(l)) inP0 = /P0/.test(l); else if (inP0 && /^\s*- \[ \]/.test(l)) p0Titles.push(clip(oneLine(l.replace(/^\s*- \[ \]\s*/, '').replace(/<!--.*?-->/g, '').replace(/\*\*/g, '')), 50)) }
    out.push(`- Todo：${items} 项未完成${p0Titles.length ? `，P0：${p0Titles.slice(0, 3).join('；')}` : ''}`)
  }
  const repo = getSection(md, '代码库变化')
  if (repo) out.push(`- 代码库日报：${clip(oneLine(repo.split('\n').find((l) => l.trim()) || ''), 160)}`)
  const report = getSection(md, '日报草稿')
  if (report) {
    const lines = report.split('\n').filter((l) => l.trim())
    const key = lines.filter((l) => /发版|上线|发布|故障|事故|回滚|告警|宕|incident|outage|release/i.test(l)).slice(0, 6)
    const heads = lines.filter((l) => /^###\s/.test(l)).map((l) => l.replace(/^###\s*/, '')).slice(0, 8)
    out.push(`- 日报草稿事项：${heads.join('；') || '（无小标题）'}`)
    if (key.length) out.push(`- 日报里和发版/故障有关的行：\n${key.map((l) => `  ${clip(oneLine(l), 140)}`).join('\n')}`)
  }
  const sessions = ['会话', '私聊会话'].map((h) => getSection(md, h)).join('\n')
  const titles = (sessions.match(/^###\s.+$/gm) || []).map((l) => clip(l.replace(/^###\s*/, ''), 70))
  if (titles.length) out.push(`- 今天的会话交接（${titles.length} 个）：${titles.slice(-5).join('；')}`)
  return redact(out.join('\n'))
}

// git 仓库最近一次提交/切换（.git/logs/HEAD 的 mtime）：roots 本身和下一级子目录
export function lastGitActivity(roots = config.companion.proactive.gitRoots) {
  let last = 0
  const look = (dir) => { try { last = Math.max(last, fs.statSync(path.join(dir, '.git', 'logs', 'HEAD')).mtimeMs) } catch {} }
  for (const r of roots || []) {
    look(r)
    let subs = []
    try { subs = fs.readdirSync(r, { withFileTypes: true }) } catch {}
    for (const s of subs) if (s.isDirectory() && !s.name.startsWith('.')) look(path.join(r, s.name))
  }
  return last || null
}

// mailCount：重要未读邮件数（只计数，不看内容；null = 邮箱不可用 / 失败）；lastMailAt：Companion 邮箱最近一封来信（companion/state.json）
export async function collectSignals({ now = new Date(), root = BRAIN, claudeRoot = CLAUDE_PROJECTS, codexRoot = CODEX_SESSIONS, chatStateFile = path.join(CHAT_DIR, 'state.json'), gitRoots, cfg = config.companion, mailCount = importantUnreadCount, lastMailAt = null } = {}) {
  const [{ times, lastWriteAt }, importantUnread] = await Promise.all([
    activityTimestamps({ from: new Date(now.getTime() - 4 * 86400000), to: now }, { claudeRoot, codexRoot }),
    Promise.resolve().then(() => mailCount()).catch(() => null),
  ])
  const chat = readJSON(chatStateFile, {}) || {}
  const feishuAt = Number(chat.lastCreateTime) || null
  const gitAt = lastGitActivity(gitRoots ?? cfg.proactive.gitRoots)
  const windowMs = (cfg.proactive.activeWindowMin ?? 30) * MIN
  const recent = { session: times.at(-1) ?? null, feishu: feishuAt, git: gitAt, sessionWrite: lastWriteAt }
  // 活跃只看人自己发消息的时间；会话文件写入和 git 提交都不算（后台 agent 半夜也在写、在提交），git 只作为白天的上下文给模型
  const activeRecently = [recent.session, recent.feishu].some((t) => t && now.getTime() - t <= windowMs && t <= now.getTime() + MIN)
  return {
    activity: summarizeActivity(times, now), recent, activeRecently,
    journal: journalSignals(readBrain(`journal/${localDate(now)}.md`, root)),
    lastInteraction: { feishu: feishuAt, mail: lastMailAt || null },
    mail: { importantUnread: Number.isFinite(importantUnread) ? importantUnread : null },
  }
}

// 来源：({ now, wm, st, cfg, companionCfg, paused, force, root, lastMailAt, signals }) → { events, watermark }
// force（her run companion）：不管检查间隔和预检，一定生成事件（限流照样在 decideDelivery 里管）
export async function pollActivity({ now, wm, st = {}, cfg = config.gate, companionCfg = config.companion, paused = false, force = false, root = BRAIN, lastMailAt = null, signals = collectSignals }) {
  const p = companionCfg.proactive || {}
  const t = now.getTime()
  if (!force && wm?.at && t - wm.at < (p.checkMin ?? 30) * MIN && wm.at <= t) return { events: [], watermark: wm }
  const watermark = { at: t }
  if (!force && !careCheck(st, { now: t, cfg, pcfg: p, paused, activeRecently: true }).ok) return { events: [], watermark }
  const sig = await signals({ now, root, cfg: companionCfg, lastMailAt })
  const mode = inQuiet(localHM(now), cfg.quietHours) ? 'sleep' : 'normal'
  return { events: [{ id: `activity:${t}`, source: 'activity', synthetic: true, care: true, time: t, from: 'Companion', body: mode === 'sleep' ? '睡觉提醒评估' : '主动关心评估', mode, activeRecently: !!sig.activeRecently, sig }], watermark }
}
