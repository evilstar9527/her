// her chat 的记忆：每次运行注入的上下文（记忆协议 + her context 情境 + 话题专属部分）、关闭话题时的交接摘要。
// 分层：CORE.md / preferences/general.md 由全局 CLAUDE.md 加载（没加载时这里兜底）；场景偏好与知识由模型自己用 brain MCP 查；
// 情境（时间、待办、今天推送过什么、最近会话）来自 context.buildContext。系统提示词不进会话历史，所以每次运行都重新组装。
import {createHash} from 'node:crypto'
import path from 'node:path'
import { config, BRAIN, CLAUDE_PROJECTS, HOME } from '../infrastructure/config.mjs'
import { readBrain } from './brain.mjs'
import { buildContext, openTodos, LIMITS } from '../infrastructure/terminal/context.mjs'
import { readSession, materialOf, withGptTurns, writeHandoff, findTranscript, readTranscript, projectDirName, span, isShortSession, CHAT_HEADING } from '../infrastructure/terminal/handoff.mjs'
import { ask } from '../infrastructure/models/gateway.mjs'
import { localDate, localStamp, clip, log, readText } from '../infrastructure/util.mjs'

export { openTodos, findTranscript, readTranscript, projectDirName }
export const HANDOFF_HEADING = CHAT_HEADING
export const CONTEXT_MAX = LIMITS.chat
export const RECENT_SUMMARY_MAX = 600

// ---------------- 上下文 ----------------
export const claudeMdImportsCore = (file = path.join(HOME, '.claude', 'CLAUDE.md')) => readText(file).includes('brain/CORE.md')

// core：'imported' = 全局 CLAUDE.md 已加载；'inline' = 下方兜底放了 CORE.md；其他 = brain 里还没有 CORE.md
export function memoryProtocol(core) {
  const where = { imported: 'brain/CORE.md 与 brain/preferences/general.md 已通过全局 CLAUDE.md 加载。', inline: 'brain/CORE.md 与通用偏好见下方「我是谁」。' }[core] || ''
  return [
    '## 记忆协议',
    `- ${where}场景偏好在 ~/brain/preferences/<topic>.md，项目/基础设施/人物等知识上下文里没有或需要细节时再用 brain_search / brain_read 查。`,
    '- 用户表达偏好或纠正（"以后…"、"别…"、"我喜欢…"、"记住…"）时，立即调用 brain_prefer 写入（topic 如 general / coding / communication / repo-digest / daily-report / todo；与已有条目冲突时用 replaces=旧条目 id 覆盖，id 由 brain_prefer 生成），并在回复末尾写一行"📝 记住了：<偏好>（pref:<id>，回复"撤销"可删除）"。',
    '- 用户回复"撤销"时，用 brain_forget 删除刚才那条：id 取最近一行"📝 记住了"里的 pref:<id>（用户回复那张卡片时，它在推送内容里）；拿不准是哪条就先 brain_read 核对，不要猜。',
    '- 偏好的写入/覆盖/撤销以本协议为准（brain 文档里的其他说法若不同，按这里做）。',
    '- 事实类新知识（项目、基础设施、人物、决定）用 brain_remember 进 inbox，等人工确认。',
    '- 不要把偏好写进 Claude 自动记忆目录（~/.claude/projects/*/memory）。',
  ].join('\n')
}

// 话题专属部分：重开时这个话题之前的交接摘要；新会话 / 重开时最近几个已关闭话题的摘要（理解"刚才那个…"），附会话记录路径供读细节
export function threadContext({ mode = 'resume', thread = null, recent = [], transcriptOf = () => null } = {}) {
  const parts = []
  // 重开时话题的当前会话已清空，旧会话在 pastSessions 末尾
  const where = (t) => { const sid = t.sessionId || t.pastSessions?.at(-1); const f = sid && transcriptOf(sid, t); return f ? `，需要细节可读会话记录 ${f}` : '' }
  if (mode === 'reopen' && thread?.handoffSummary) {
    parts.push(`## 此话题之前的交接摘要\n这是此话题之前的交接摘要（话题「${thread.title || '?'}」，原会话已关闭${where(thread)}）：\n${clip(thread.handoffSummary, 3000)}`)
  }
  if (mode !== 'resume' && recent.length) {
    parts.push(`## 最近会话摘要（最近关闭的话题，用于理解"刚才那个…"之类的指代）\n${recent.map((t) =>
      `### 话题「${t.title || '?'}」（${t.closedAt ? `${localStamp(t.closedAt)} 关闭` : '已关闭'}${where(t)}）\n${clip(t.handoffSummary, RECENT_SUMMARY_MAX)}`).join('\n\n')}`)
  }
  return parts.join('\n\n')
}

// 记忆协议（+ 兜底 CORE）+ her context --for chat（≤6000）+ 话题专属部分
export function buildChatContext({ root = BRAIN, now = new Date(), claudeMd, mode = 'resume', thread = null, recent = [], transcriptOf } = {}) {
  const imported = claudeMdImportsCore(claudeMd)
  const core = imported ? '' : readBrain('CORE.md', root).trim() // 全局 CLAUDE.md 还没 @import CORE.md：兜底放进来
  const parts = [memoryProtocol(imported ? 'imported' : core ? 'inline' : 'none')]
  if (core) {
    const general = readBrain('preferences/general.md', root).trim()
    parts.push(`## 我是谁（brain/CORE.md）\n${clip(core, 6000)}${general ? `\n\n### 通用偏好（brain/preferences/general.md）\n${clip(general, 3000)}` : ''}`)
  }
  parts.push(buildContext({ kind: 'chat', max: CONTEXT_MAX, root, now }))
  const tc = threadContext({ mode, thread, recent, transcriptOf })
  if (tc) parts.push(tc)
  return parts.join('\n\n')
}

// ---------------- 交接摘要 ----------------
// 话题的会话 → 3-8 条要点 → journal/<会话开始日期>.md 的「## 私聊会话」→ git commit。时间范围取自会话记录本身（没有再用状态里的）。
// 幂等：同一会话的小节已存在就直接读回。返回 { date, summary, text, end } 或 null（没有记录 / 没有可总结的内容）；失败抛错。
// checkShort：轮数未知（升级前的会话）时按会话记录判断短会话（isShortSession），短的不写
// gptTurns：Claude 中转故障期间 GPT 代答的几轮（话题的 t.gptTurns），按时间并进会话记录一起总结
// 增量（her chat 巡检：话题闲置 ≥ handoff.idleMin 分钟就先写一段）：after = 上次总结到的时刻，只总结之后的部分；cont = 之前写过，标题加"（续）"；
// partial / cont 时新增部分是短会话（寒暄、一句"好的"）就先不写，等之后连同新内容一起
export async function handoff({ sessionId, startedAt, lastActiveAt, cwd = config.chat.cwd || HOME, topic = '', checkShort = false, routeTurns = null, gptTurns = null, after = null, cont = false, partial = false, force = false }, {
  root = BRAIN, projectsRoot = CLAUDE_PROJECTS, askFn = ask, timeoutMs = (config.chat.handoffTimeoutSec || 90) * 1000,
} = {}) {
  const sid8 = String(sessionId).slice(0, 8)
  const file = routeTurns ? null : findTranscript(sessionId, cwd, projectsRoot)
  if (!file && !routeTurns) { log(`chat 交接：找不到会话 ${sid8} 的记录，跳过`); return null }
  const s = routeTurns ? { turns: routeTurns } : await readSession(file)
  if (gptTurns?.length) s.turns = withGptTurns(s.turns, gptTurns)
  if (after) s.turns = s.turns.filter((e) => e.ts && Date.parse(e.ts) > Date.parse(after))
  const stamped = s.turns.filter((e) => e.ts)
  Object.assign(s, { userCount: s.turns.filter((e) => e.kind === 'user').length, chars: s.turns.reduce((n, e) => n + e.text.length, 0), start: stamped[0]?.ts || null, end: stamped.at(-1)?.ts || null })
  if (!s.turns.length) { if (!after) log(`chat 交接：会话 ${sid8} 没有可总结的内容，跳过`); return null }
  if (!force && (checkShort || cont || partial) && isShortSession(s)) { if (!partial) log(`chat 交接：会话 ${sid8} ${cont ? '新增部分' : ''}是短会话，不写摘要`); return null }
  const end = new Date(s.end || lastActiveAt || Date.now())
  const start = new Date(s.start || startedAt || end)
  const title = `### ${sid8} · ${span(start, end)}${topic ? ` · ${clip(topic.replace(/\s+/g, ' '), 30)}` : ''}${cont ? '（续）' : ''}`
  const id=routeTurns?' · '+createHash('sha256').update(JSON.stringify([sessionId,s.turns])).digest('hex').slice(0,12):''
  const r = await writeHandoff({
    date: localDate(start), heading: CHAT_HEADING, title:title+id, what: `在飞书私聊中处理任务的一个会话${cont ? '（接着之前的部分）' : ''}`,
    material: materialOf(s.turns,Number.MAX_SAFE_INTEGER), commitMsg: `her chat 交接 ${sid8}${cont ? '（续）' : ''}`,
  }, { root, askFn, timeoutMs })
  log(`chat 交接：会话 ${sid8} 的${partial ? '增量' : ''}摘要${r.reused ? '已存在于' : '已写入'} journal/${r.date}.md`)
  return { ...r, end: s.end || null, receipt:{date:r.date,title:title+id} }
}
