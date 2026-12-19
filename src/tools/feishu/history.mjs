// 拉一个时间窗内与我有关的飞书消息并归一化：@我、单聊、我自己发的，以及被回复的父消息。
import { config } from '../../infrastructure/config.mjs'
import { lark } from './feishu.mjs'
import { isoLocal, parseLocalStamp, clip, oneLine, chunk, log, redact } from '../../infrastructure/util.mjs'

const ME = config.feishu.userOpenId
const BOT_ID = config.feishu.appId // 本机器人自己发的卡片（今日 Todo、日报、失败告警）不能再当输入

// 飞书账号：主账号（Example-Org，lark-cli 默认 profile）+ config.feishu.extraAccounts（如 studio，lark-cli --profile）。
// 不同租户的 open_id 不同，所以"我"按账号区分；org 用来在材料里标注消息来自哪个组织
export const MAIN_ACCOUNT = { name: '', profile: '', me: ME }
export const extraAccounts = () => (config.feishu.extraAccounts || []).map((a) => ({ name: a.name, profile: a.profile, me: a.userOpenId }))
const profileArgs = (acct) => (acct?.profile ? ['--profile', acct.profile] : [])

// 登录码/验证码之类：整条丢弃，绝不进 LLM 或输出
const SENSITIVE_RE = /login code|log-in code|sign[- ]?in code|verification code|confirmation code|authentication code|security code|access code|launch code|one[- ]time (pass)?code|\botp\b|\b2fa\b|\bmfa\b|passcode|magic link|sign[- ]?in link|login link|password reset|reset your password|验证码|校验码|动态码|登录码|安全码|确认码|授权码|认证码|短信码|动态密码|一次性密码|登录链接|重置密码/i
// "上下文词 + 附近 4-8 位数字"：Your code is 482913 / 482913 is your code
const CODE_NEAR_RE = /\bcode\s*(?:is|:|：|=)\s*\d{4,8}\b|\bpin\s*(?:is|:|：)?\s*\d{4,8}\b|(?<![代编源解])码\s*(?:是|为|:|：)?\s*\d{4,8}\b|\b\d{4,8}\b\s+is\s+your\b/i
export const isSensitive = (text) => SENSITIVE_RE.test(String(text)) || CODE_NEAR_RE.test(String(text))

// 把飞书 content 变成一行可读文本；卡片只留标题
export function cleanText(raw, msgType) {
  const s = String(raw ?? '')
  if (msgType === 'interactive') {
    const title = s.match(/<card title="([^"]*)"/)?.[1]
    return clip(oneLine(title || s), 200)
  }
  if (msgType === 'image') return '[图片]'
  if (msgType === 'file') return `[文件] ${s.match(/name="([^"]*)"/)?.[1] || ''}`.trim()
  return clip(oneLine(s), 800)
}

export function normalize(m, via, acct = MAIN_ACCOUNT) {
  const senderType = m.sender?.sender_type === 'user' ? 'user' : 'bot'
  // 机器人/应用消息不分类型只留开头（标题），正文可能是整封邮件；所有文本都先脱敏再往下传
  const text = redact(senderType === 'bot' ? clip(cleanText(m.content, m.msg_type), 80) : cleanText(m.content, m.msg_type))
  return {
    id: m.message_id,
    chatId: m.chat_id,
    time: m.create_time, // 本地 YYYY-MM-DD HH:MM
    sender: m.sender?.name || m.sender?.id || '?',
    senderId: m.sender?.id,
    senderType,
    org: acct.name,
    isMe: m.sender?.id === acct.me,
    isOwnBot: m.sender?.id === BOT_ID,
    mentionsMe: (m.mentions || []).some((x) => x.id === acct.me),
    msgType: m.msg_type,
    text,
    sensitive: isSensitive(m.content),
    link: m.message_app_link,
    replyTo: m.reply_to || null,
    via: new Set([via]),
  }
}

// 合并多路搜索结果（同一消息可能既是 @我 又在单聊里）
export function mergeById(lists) {
  const map = new Map()
  for (const msg of lists.flat()) {
    const old = map.get(msg.id)
    if (old) msg.via.forEach((v) => old.via.add(v))
    else map.set(msg.id, msg)
  }
  return [...map.values()]
}

// 我在同一会话里、这条消息之后说过话 → 大概率已回复/处理过（降优先级信号）
export function repliedAfter(msg, mine) {
  const t = parseLocalStamp(msg.time).getTime()
  return mine.some((m) => m.chatId === msg.chatId && parseLocalStamp(m.time).getTime() >= t && m.id !== msg.id)
}

// 分类：asks=需要我关注的人发消息；notices=机器人/邮件通知（只留标题）；mine=我发的；parents=上下文
export function classify(messages, parents = new Map()) {
  const safe = messages.filter((m) => !m.sensitive && !m.isOwnBot)
  const withParent = (m) => {
    const p = m.replyTo && parents.get(m.replyTo)
    return { ...m, parent: p && !p.sensitive ? { sender: p.isMe ? '我' : p.sender, text: p.text, time: p.time } : null }
  }
  const mine = safe.filter((m) => m.isMe).map(withParent)
  const asks = safe
    .filter((m) => !m.isMe && m.senderType === 'user' && (m.via.has('at') || m.via.has('p2p') || m.mentionsMe))
    .map((m) => ({ ...withParent(m), repliedByMe: repliedAfter(m, mine) }))
  const notices = safe.filter((m) => !m.isMe && m.senderType === 'bot')
  return { asks, notices, mine, droppedSensitive: messages.filter((m) => m.sensitive).length }
}

// 一次搜索最多 40 页 × 50 条；还有 has_more 就把时间窗对半拆开再搜，拆到 1 小时还拿不全就标记截断
export async function searchWindow(from, to, extra, via, { larkFn = lark, depth = 0, acct = MAIN_ACCOUNT } = {}) {
  const j = await larkFn([...profileArgs(acct), 'im', '+messages-search', '--as', 'user', '--start', isoLocal(from), '--end', isoLocal(new Date(to.getTime() - 1000)),
    '--page-all', '--page-limit', '40', '--no-reactions', '--page-size', '50', ...extra])
  const msgs = (j.data?.messages || []).map((m) => normalize(m, via, acct))
  if (!j.data?.has_more) return { messages: msgs, truncated: false }
  if (to - from <= 3600000 || depth >= 6) {
    log(`飞书搜索结果被截断：${acct.name ? acct.name + ' ' : ''}${isoLocal(from)}..${isoLocal(to)} ${extra.join(' ')}`)
    return { messages: msgs, truncated: true }
  }
  const mid = new Date(from.getTime() + Math.floor((to - from) / 2 / 60000) * 60000)
  const a = await searchWindow(from, mid, extra, via, { larkFn, depth: depth + 1, acct })
  const b = await searchWindow(mid, to, extra, via, { larkFn, depth: depth + 1, acct })
  return { messages: [...a.messages, ...b.messages], truncated: a.truncated || b.truncated }
}

export async function mget(ids, acct = MAIN_ACCOUNT) {
  const out = new Map()
  for (const batch of chunk([...new Set(ids)], 50)) {
    const j = await lark([...profileArgs(acct), 'im', '+messages-mget', '--as', 'user', '--message-ids', batch.join(',')])
    for (const m of j.data?.messages || []) out.set(m.message_id, normalize(m, 'parent', acct))
  }
  return out
}

// from/to 是 Date；返回 classify 的结果（外加 truncated）
export async function fetchRelevant(from, to, { include = ['at', 'p2p', 'mine'], acct = MAIN_ACCOUNT } = {}) {
  const searches = { at: ['--is-at-me'], p2p: ['--chat-type', 'p2p'], mine: ['--sender', acct.me] }
  const lists = []
  let truncated = false
  for (const via of include) {
    const r = await searchWindow(from, to, searches[via], via, { acct })
    lists.push(r.messages)
    truncated ||= r.truncated
  }
  const messages = mergeById(lists).sort((a, b) => a.time.localeCompare(b.time))
  const have = new Map(messages.map((m) => [m.id, m]))
  const missing = messages.map((m) => m.replyTo).filter((id) => id && !have.has(id))
  const parents = new Map([...have, ...(missing.length ? await mget(missing, acct) : [])])
  const res = { ...classify(messages, parents), truncated }
  log(`feishu${acct.name ? ' ' + acct.name : ''} ${isoLocal(from)}..${isoLocal(to)}: ${messages.length} 条（@我/单聊 ${res.asks.length}，通知 ${res.notices.length}，我发 ${res.mine.length}，剔除敏感 ${res.droppedSensitive}${truncated ? '，结果被截断' : ''}）`)
  return res
}

// 主账号 + 额外账号一起拉。额外账号失败（未登录、token 过期）只记日志并写进 failed，不影响主账号的结果
export async function fetchAllAccounts(from, to, opts = {}, { fetchFn = fetchRelevant, accounts = extraAccounts() } = {}) {
  const main = await fetchFn(from, to, opts)
  const res = { ...main, failed: [] }
  for (const acct of accounts) {
    try {
      const r = await fetchFn(from, to, { ...opts, acct })
      for (const k of ['asks', 'notices', 'mine']) res[k] = [...res[k], ...r[k]]
      res.droppedSensitive += r.droppedSensitive
      res.truncated ||= r.truncated
    } catch (e) {
      log(`飞书 ${acct.name} 拉取失败：${e.message}`)
      res.failed.push(acct.name)
    }
  }
  return res
}
