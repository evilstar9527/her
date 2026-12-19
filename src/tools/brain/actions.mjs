import fs from 'node:fs'
import path from 'node:path'
import { BRAIN, config } from '../../infrastructure/config.mjs'
import { search, safeResolve, appendInbox } from '../../memory/brain.mjs'
import { prefer, forget } from '../../memory/preferences.mjs'
import { companionNote } from '../../memory/journal.mjs'
import { syncCodex } from '../../infrastructure/terminal/codex-sync.mjs'
import { createSchedule, confirmTitle, SCHEDULE_EVENTS, SCHEDULES_FILE } from '../../infrastructure/scheduler/schedules.mjs'
import { appendOutboxEvent } from '../work/attach.mjs'
import { speakable, SPEAK_EVENTS } from '../feishu/voice.mjs'
import { follow, validateFollow } from '../../life/follow.mjs'
import { untrustedBlock, CONFIRM_TOOLS, sessionUntrusted, markUntrusted, deferWrite } from '../work/trust.mjs'
import { validateSchedule } from '../../infrastructure/scheduler/schedules.mjs'
import { TOPIC_RE, ID_RE } from '../../memory/preferences.mjs'
import { KINDS } from '../../memory/journal.mjs'
import { localDate, localStamp, clip, oneLine, containsSecret, log } from '../../infrastructure/util.mjs'
// 偏好变了：同步到 ~/.codex/AGENTS.md 的标记块（只对真实 brain；AGENTS.md 里还没有标记——没装过——就不动）
function afterPrefChange(root) {
  if (root !== BRAIN) return
  try { syncCodex({ root, onlyIfMarked: true }) } catch (e) { log(`sync-codex 失败：${e.message}`) }
}

// 待确认前先校验（和真写时同一套规则），模型当场就能知道参数不对
const PRE_CHECK = {
  follow_up: (a, now) => validateFollow(a, now.getTime()),
  brain_prefer: (a) => { if (!TOPIC_RE.test(String(a.topic ?? '').trim().toLowerCase().replace(/\.md$/, ''))) throw new Error('topic 必须是 1-40 位的小写字母/数字/连字符'); if (!oneLine(a.preference)) throw new Error('preference 不能为空') },
  brain_forget: (a) => { if (!ID_RE.test(String(a.id ?? '').trim())) throw new Error('id 必须是 6 位十六进制') },
  schedule_create: (a, now) => validateSchedule(a, { now: now.getTime() }),
  companion_note: (a) => { if (!KINDS.includes(String(a.kind ?? '').trim())) throw new Error(`kind 只能是 ${KINDS.join(' / ')}`); if (!oneLine(a.text)) throw new Error('text 不能为空') },
}
const DEFERRED = '这个话题读过不可信内容（邮件 / 转发的消息 / 推送卡片原文），会长期生效的改动要 用户 确认：her 会在话题里发一张确认卡片，他对卡片回复「好」才生效。现在还没生效，回复里一句话告诉他去确认。'

export function callTool(name, args = {}, opts = {}) {
  const { env = process.env, now = new Date() } = opts
  if (name === 'mail_ask') {
    if (!markUntrusted('mail_ask', env)) throw new Error('mail_ask 只能在 her 的飞书私聊会话里用')
    return import('../mail/reader.mjs').then((m) => m.mailAsk(args))
  }
  if (name === 'follow_up' && args.action === 'list') {
    if (!markUntrusted('follow_up', env)) throw Error('无法标记外部来源，未读取')
    return untrustedBlock(follow(args, { file: opts.followFile }), { what:'跟进记录' })
  }
  if (CONFIRM_TOOLS.includes(name) && sessionUntrusted(env)) {
    PRE_CHECK[name](args, now)
    if (containsSecret(JSON.stringify(args))) throw new Error('内容里疑似有密钥/token 的值，不能写')
    if (!deferWrite(name, args, env)) throw new Error('这个话题读过不可信内容，这类改动要 用户 确认，但确认卡片登记失败：这次没有生效')
    return DEFERRED
  }
  return runTool(name, args, opts)
}

// 真正执行（守护进程确认后也调它，不再看信任标记）
export function runTool(name, args = {}, { root = BRAIN, now = new Date(), env = process.env, schedulesFile = SCHEDULES_FILE, followFile } = {}) {
  if (name === 'follow_up') return follow(args, { file: followFile, now: now.getTime(), source: 'chat:' + (env.HER_CHAT_REPLY_TO || 'confirmed') })
  if (name === 'schedule_create') {
    const it = createSchedule(args, { file: schedulesFile, now: now.getTime(), createdVia: 'feishu' })
    const card = appendOutboxEvent(SCHEDULE_EVENTS, { id: it.id, kind: 'create' }, env)
    return [
      `已建定时任务 #${it.id}：${confirmTitle(it, now.getTime())}（cron ${it.cron}，Asia/Shanghai；离线错过 ${it.catchUpHours} 小时内醒来补跑一次）。`,
      card ? 'her 会在本话题发确认卡片：用户 回复那张卡片「撤销」即删除；/cron 查看、暂停、删除。回复里一句话确认即可。' : '查看、暂停、删除用 her cron list / pause / rm。',
    ].join('\n')
  }
  if (name === 'companion_speak') {
    if (containsSecret(String(args.text ?? ''))) throw new Error('内容里疑似有密钥/token，不能念出来')
    const text = speakable(args.text, config.companion.voice?.maxChars || 300)
    if (!text) throw new Error('text 为空（或去掉 markdown、链接、代码后没有能念的内容）')
    const dir = env.HER_CHAT_OUTBOX
    if (dir && fs.existsSync(path.join(dir, SPEAK_EVENTS))) return '这次回复已经有一条语音了（每次最多一条），这条没有发。'
    if (!appendOutboxEvent(SPEAK_EVENTS, { text }, env)) return '只有在飞书私聊会话里才能发语音，这次没有发。'
    return `好，her 会在文字回复之后把这段话（${[...text].length} 字）合成语音发到当前话题。`
  }
  if (name === 'brain_search') {
    if (!args.query?.trim()) throw new Error('query 不能为空')
    const res = search(args.query, { root, limit: Math.min(Number(args.limit) || 10, 50), includeInbox: args.include_inbox === true, now: now.getTime() })
    if (!res.length) return `没有找到与「${args.query}」相关的内容。`
    return res.map((r) => `## ${r.path}（命中 ${r.hits}，关键词：${r.matchedTerms.join(' ') || '弱匹配'}）\n` +
      r.matches.map((m) => `L${m.line}:\n${m.text}`).join('\n---\n')).join('\n\n')
  }
  if (name === 'brain_read') {
    const p = safeResolve(root, args.path)
    if (!fs.existsSync(p) || !fs.statSync(p).isFile()) throw new Error(`文件不存在：${args.path}`)
    return clip(fs.readFileSync(p, 'utf8'), 200_000)
  }
  if (name === 'brain_remember') {
    for (const k of ['file', 'content', 'reason']) if (!String(args[k] ?? '').trim()) throw new Error(`${k} 不能为空`)
    safeResolve(root, args.file) // 只校验目标在 brain 内，不写它
    if (containsSecret(`${args.file}\n${args.content}\n${args.reason}`)) throw new Error('内容里疑似有密钥/token 的值；brain 只记它在哪（例如钥匙串 service 名），不记值')
    const file = appendInbox(localDate(now), `## [mcp] 建议写入 ${args.file}（${localStamp(now)}）\n- 原因：${args.reason.trim()}\n\n${args.content.trim()}`, root)
    return `已记到 ${file.replace(root, '~/brain')}，等待人工审阅后合入 ${args.file}。`
  }
  if (name === 'brain_prefer') {
    return prefer(args, { root, now }).then((r) => (afterPrefChange(root), r)).then((r) => [
      `已写入 ~/brain/${r.file}（id: ${r.id}），当场生效：${r.entry}`,
      r.replaced ? `已删除被覆盖的旧条目：${r.replaced}` : r.replacesMissing ? `没找到要覆盖的旧条目 ${args.replaces}（新条目照常写入）` : '',
      typeof r.committed === 'string' ? r.committed : '',
      `撤销：brain_forget("${r.id}")`,
    ].filter(Boolean).join('\n'))
  }
  if (name === 'companion_note') {
    return companionNote(args, { root, now }).then((r) => `已记到 ~/brain/${r.file}${typeof r.committed === 'string' ? `（${r.committed}）` : ''}`)
  }
  if (name === 'brain_forget') {
    return forget(args.id, { root }).then((r) => (afterPrefChange(root), r)).then((r) => `已从 ~/brain/${r.file} 删除：${r.removed}${typeof r.committed === 'string' ? `\n${r.committed}` : ''}`)
  }
  throw Object.assign(new Error(`未知工具：${name}`), { rpcCode: -32602 })
}
