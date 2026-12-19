// 主动引擎的硬规则（纯函数，不花钱）：哪些事件直接丢、哪些是紧急规则事件（跳过分诊）、哪些是主动关心（activity 来源）、
// 唯一一套限流（暂停 / 每日名额 / 间隔 / 安静时段 / 睡觉提醒，事件提醒和主动关心共用）、反馈解析、按发件人降权、链接过滤。
import { config } from '../../infrastructure/config.mjs'
import { localHM, localDate, addDays, clip, oneLine } from '../../infrastructure/util.mjs'

const MIN = 60000
const H = 3600000

// ---------------- 时间 ----------------
export function inQuiet(hm, quiet = '23:00-09:00') {
  const [a, b] = String(quiet).split('-')
  if (!a || !b) return false
  return a <= b ? hm >= a && hm < b : hm >= a || hm < b
}
// 一"夜"按傍晚的日期算：安静时段结束（09:00）之前都算前一天的夜里。每日名额也按它切日（"醒着的一天"）
const quietEnd = (q) => String(q).split('-')[1] || '09:00'
export const nightOf = (now, quiet = '23:00-09:00') => (localHM(now) < quietEnd(quiet) ? addDays(localDate(now), -1) : localDate(now))

// 发件人键：同一来源的同一个人（飞书按 open_id，Gmail 按地址，其他按显示名）
export function senderKey(ev) {
  if (ev.source === 'gmail') return `gmail:${(String(ev.from || '').match(/<([^<>]+)>/)?.[1] || ev.from || '?').trim().toLowerCase()}`
  return `${ev.source}:${ev.fromId || ev.from || '?'}`
}

const re = (s, flags = 'i') => { try { return s ? new RegExp(s, flags) : null } catch { return null } }

// 紧急关键词只看这条消息自己的话：去掉 feishuEvents 加在前面的父消息引用和所有链接（文档 token 里常有 "p0" 之类的串）
export const urgentText = (ev) => `${ev.subject || ''}\n${String(ev.body || '').replace(/^（回复 [^\n]*）\n/, '')}`.replace(/\bhttps?:\/\/\S+/gi, ' ')

// → { action: 'drop' | 'urgent' | 'gate' | 'care', reason }
// ev：{ id, source, from, fromId, senderType('user'|'bot'), chatId, time(ms), body, sensitive, mine, ownBot, replied, activeChat, skipLabel, kind('calendar') }
export function ruleCheck(ev, { now = Date.now(), cfg = config.gate, botChatId = config.chat?.chatId } = {}) {
  if (ev.source === 'activity') return { action: 'care', reason: ev.mode || 'normal' } // 主动关心：程序自己生成的事件，不分诊
  if (ev.sensitive) return { action: 'drop', reason: 'sensitive' } // 验证码 / 登录码：整条不进任何模型
  if (ev.mine) return { action: 'drop', reason: 'own' }
  if (ev.ownBot) return { action: 'drop', reason: 'own-bot' }
  if (ev.source === 'feishu' && botChatId && ev.chatId === botChatId) return { action: 'drop', reason: 'companion-chat' } // Companion 自己的私聊
  if (ev.skipLabel) return { action: 'drop', reason: `gmail-${String(ev.skipLabel).toLowerCase()}` }
  if (ev.source === 'calendar') {
    if (!ev.remind) return { action: 'drop', reason: 'calendar-not-soon' }
    return ev.confirmed === false ? { action: 'gate', reason: null } : { action: 'urgent', reason: 'calendar-soon' } // 没确认的邀请：普通分诊（受安静时段约束）
  }
  if (ev.time && now - ev.time > (cfg.maxCatchUpHours ?? 6) * 3600000) return { action: 'drop', reason: 'stale' }
  if (ev.replied) return { action: 'drop', reason: 'replied' } // 他在这条之后已经在同一会话里说过话
  if (ev.activeChat) return { action: 'drop', reason: 'active-chat' } // 他正在这个会话里聊
  const u = cfg.urgent || {}
  const own = urgentText(ev)
  if (ev.senderType === 'bot') {
    if (re(u.pattern, '')?.test(own) && re(u.alertSenderPattern)?.test(ev.from || '')) return { action: 'urgent', reason: 'alert' }
    return { action: 'drop', reason: 'bot-notice' }
  }
  if (ev.fromId && (u.senderIds || []).includes(ev.fromId) && re(u.bossPattern ?? u.pattern, '')?.test(own)) return { action: 'urgent', reason: 'boss-urgent' }
  return { action: 'gate', reason: null }
}

// ---------------- 限流（唯一一套） ----------------
// sent（gate/state.json）：[{ id, at, kind: 'event' | 'care', urgent, text, pending? }]；旧记录没有 kind = 事件提醒
export const isCare = (s) => s.kind === 'care'
// 今天（09:00 切日）已发的主动消息（事件提醒 + 主动关心，含正在发的 pending）
export const sentToday = (st, now, cfg = config.gate) => (st.sent || []).filter((s) => nightOf(new Date(s.at), cfg.quietHours) === nightOf(new Date(now), cfg.quietHours))

// 名额分四类，互不占用：普通事件（maxPerDay）、日程提醒（calendarMaxPerDay）、告警 / 上级（urgentMaxPerDay，防告警风暴）、主动关心（companion.proactive.maxPerDay）。
// sent.urgent 是紧急原因（旧记录是 true，算告警）
export const urgentClass = (reason) => (!reason ? null : reason === 'calendar-soon' ? 'calendar' : 'alert')
export const batchUrgent = (events) => events.find((e) => urgentClass(e.urgent) === 'alert')?.urgent || events.find((e) => e.urgent)?.urgent || false
const classOf = (s) => (isCare(s) ? 'care' : urgentClass(s.urgent === true ? 'alert' : s.urgent))
export function capLeft(today, cls, cfg = config.gate, pcfg = config.companion.proactive) {
  const max = cls === 'care' ? pcfg?.maxPerDay ?? 3 : !cls ? cfg.maxPerDay ?? 8 : cls === 'calendar' ? cfg.calendarMaxPerDay ?? 12 : cfg.urgentMaxPerDay ?? 12
  return max - today.filter((s) => classOf(s) === cls).length
}
// 最近一条（含 pending：别处已预留、正在发）主动消息的时间；urgentToo=false 时不算紧急的
const lastSentAt = (st, urgentToo) => Math.max(0, ...(st.sent || []).filter((s) => urgentToo || !s.urgent).map((s) => s.at || 0))

// 主动关心（activity 事件）能不能发：→ { ok, mode: 'normal' | 'sleep' } | { ok: false, reason }
// 白天：名额、和任何一条主动消息隔 minGapMin、两次评估隔 minIntervalHours；安静时段：只有睡觉提醒时段（23:00-04:00）里他最近仍在活跃，
// 每晚最多一条睡觉提醒（夜间评估另记间隔）。ignoreInterval：发送前的复核（评估时间已经在 LLM 调用前记下了）
export function careCheck(st, { now = Date.now(), cfg = config.gate, pcfg = config.companion.proactive, paused = false, activeRecently = false, ignoreInterval = false } = {}) {
  const t = +now
  const no = (reason) => ({ ok: false, reason })
  if (paused) return no('paused')
  if (capLeft(sentToday(st, t, cfg), 'care', cfg, pcfg) <= 0) return no('daily-cap')
  if (t - lastSentAt(st, true) < (cfg.minGapMin ?? 20) * MIN) return no('min-gap')
  const c = st.care || {}
  const interval = (pcfg.minIntervalHours ?? 2) * H
  const hm = localHM(new Date(t))
  if (inQuiet(hm, cfg.quietHours)) {
    if (!activeRecently || !inQuiet(hm, pcfg.sleepReminderHours || '23:00-04:00')) return no('quiet') // 早上（04:00 以后）开工不算熬夜
    if (c.sleepReminderNight === nightOf(new Date(t), cfg.quietHours)) return no('quiet-reminded')
    if (!ignoreInterval && c.lastSleepEvalAt && t - c.lastSleepEvalAt < interval) return no('interval')
    return { ok: true, mode: 'sleep' }
  }
  if (!ignoreInterval && c.lastEvalAt && t - c.lastEvalAt < interval) return no('interval')
  return { ok: true, mode: 'normal' }
}

// 候选（紧急规则事件 + 分诊放行 + 之前攒着的 + 主动关心）→ { send, hold, drop: [{ ev, reason }], care }
// 紧急：不受安静时段 / 间隔 / 普通上限约束（有自己的上限）；非紧急：安静时段丢，到上限丢，没到间隔先攒着（超过 holdMaxMin 丢）。
// 有紧急事件要发时，攒着的非紧急事件一起带上（合成一条，不多占名额）。主动关心不攒：过了 careCheck 就是 plan.care，否则丢（下次检查再生成）
export function decideDelivery(cands, { st, now = Date.now(), cfg = config.gate, pcfg = config.companion.proactive, paused = false } = {}) {
  const send = [], hold = [], drop = []
  let care = null
  const today = sentToday(st, now, cfg)
  const left = { calendar: capLeft(today, 'calendar', cfg), alert: capLeft(today, 'alert', cfg) }
  const normalLeft = capLeft(today, null, cfg)
  const gapOk = now - lastSentAt(st, false) >= (cfg.minGapMin ?? 20) * MIN
  const quiet = inQuiet(localHM(new Date(now)), cfg.quietHours)
  const seen = new Set()
  for (const ev of cands) {
    if (seen.has(ev.id)) continue
    seen.add(ev.id)
    if (ev.care) {
      const r = careCheck(st, { now, cfg, pcfg, paused, activeRecently: ev.activeRecently })
      if (!r.ok) drop.push({ ev, reason: r.reason })
      else { ev.mode = r.mode; care = ev }
      continue
    }
    if (paused) { drop.push({ ev, reason: 'paused' }); continue }
    if (st.notified?.[ev.id]) { drop.push({ ev, reason: 'already-notified' }); continue }
    if (ev.urgent) { const c = urgentClass(ev.urgent); if (left[c] > 0) send.push(ev); else drop.push({ ev, reason: c === 'calendar' ? 'calendar-cap' : 'urgent-cap' }); continue }
    if (quiet) { drop.push({ ev, reason: 'quiet' }); continue }
    if (normalLeft <= 0) { drop.push({ ev, reason: 'daily-cap' }); continue }
    if (ev.passedAt && now - ev.passedAt > (cfg.holdMaxMin ?? 120) * MIN) { drop.push({ ev, reason: 'hold-expired' }); continue }
    if (!gapOk) { hold.push(ev); continue }
    send.push(ev)
  }
  if (send.some((e) => e.urgent) && hold.length) send.push(...hold.splice(0))
  return { send, hold, drop, care }
}

// 发送前在 state 锁里的复核（LLM 调用期间被关掉、别处已发过这些事件、名额用完、跨过安静时段边界）：→ 不能发的原因 | null
// item：{ kind: 'event', eventIds, urgent } | { kind: 'care', mode, activeRecently }
export function reserveCheck(s, item, { now = Date.now(), cfg = config.gate, pcfg = config.companion.proactive } = {}) {
  if (item.kind === 'care') {
    const r = careCheck(s, { now, cfg, pcfg, activeRecently: item.activeRecently, ignoreInterval: true })
    return !r.ok ? r.reason : r.mode !== item.mode ? 'mode-changed' : null
  }
  if (s.off) return 'off'
  if (item.eventIds.some((id) => s.notified?.[id])) return 'already-notified'
  const cls = urgentClass(item.urgent)
  if (capLeft(sentToday(s, now, cfg), cls, cfg) <= 0) return cls === 'calendar' ? 'calendar-cap' : cls ? 'urgent-cap' : 'daily-cap'
  return null
}

// 主动关心的状态（her companion status / /status）：今日已发、下次评估大约什么时候（检查每 checkMin 分钟一次，只是估计）
export function careStatus(st, { now = new Date(), cfg = config.gate, pcfg = config.companion.proactive, paused = false } = {}) {
  const today = sentToday(st, now, cfg).filter(isCare).length
  let next = null
  if (!paused && pcfg?.enabled) {
    let t = Math.max(now.getTime(), (st.care?.lastEvalAt || 0) + (pcfg.minIntervalHours ?? 2) * H)
    for (let i = 0; i < 48 && inQuiet(localHM(new Date(t)), cfg.quietHours); i++) t += 30 * MIN // 跳过安静时段（睡觉提醒另算）
    next = new Date(t)
  }
  return { today, max: pcfg?.maxPerDay ?? 3, next, quietHours: cfg.quietHours }
}

export const CARE_LABEL = { paused: '用户 暂停了主动消息', 'daily-cap': '今天已达上限', 'min-gap': '刚发过一条主动消息（共用间隔）', quiet: '安静时段（用户 不活跃，或不在睡觉提醒时段）', 'quiet-reminded': '今晚已提醒过睡觉', interval: '距上次评估不到间隔', 'mode-changed': '评估期间跨过了安静时段边界' }

// ---------------- 反馈 ----------------
// 只认"整句就是反馈"的短回复（对事件消息卡片的回复）；其他回复照常交给私聊会话
const FB_PUNCT = /[\s，,。.!！~～?？…、:：;；"'“”「」()（）]+/g
const FB_HEAD = /^(?:companion|好的?|嗯+|哦+|这条|这个|这次)+/i
const FB_EMOJI_TAIL = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]+$/u
const FB_TAIL = /(?:啦|了|呀|啊|哈+|哦|喔|嘛|呢|吧|哇|呐|捏)+$/
const POS = /^(?:谢谢(?:你)?|谢了|谢|多谢|感谢|thx|thanks?|thankyou|有用|很有用|挺有用|有帮助|帮大忙|好评|赞|点赞|不错|做得好|干得好|good|nice|useful|👍+|❤️?|♥️?)$/i
// 不收"不用 / 不需要 / 不用管 / 别管我 / 别操心"：卡片常问"要我帮你起草回复吗"，这些是对帮忙的回答（我自己来），不是说提醒没必要
const NEG = /^(?:多管闲事|没必要|不必要|没必要提醒|没用|无用|没意义|别提醒(?:我)?|不用提醒(?:我)?|这种不用(?:提醒|告诉我)?|这种别管|这种不用管|打扰到我|差评|useless|notneeded|unnecessary|👎+)$/i
export function parseFeedback(text) {
  const t = String(text ?? '').trim()
  if (!t || t.length > 16) return null
  const base = t.replace(FB_PUNCT, '').replace(FB_HEAD, '')
  for (const core of [base.replace(FB_TAIL, ''), base.replace(FB_EMOJI_TAIL, '').replace(FB_TAIL, '')]) { // "很有用👍"：去掉末尾表情再认一次
    if (!core) continue
    if (POS.test(core)) return 'positive'
    if (NEG.test(core)) return 'negative'
  }
  return null
}

// 同一发件人 days 天内被回过 ≥ n 次"没必要"：返回这些发件人键
export function suppressedSenders(rows, { now = Date.now(), cfg = config.gate } = {}) {
  const cnt = new Map()
  for (const r of rows || []) {
    if (r.label !== 'negative' || now - (r.at || 0) > (cfg.suppressDays ?? 14) * 86400000) continue
    for (const s of new Set(r.senders || [])) cnt.set(s, (cnt.get(s) || 0) + 1)
  }
  return new Set([...cnt].filter(([, n]) => n >= (cfg.suppressAfterNegatives ?? 2)).map(([s]) => s))
}

// ---------------- 输出过滤 ----------------
// Companion 写的正文里的链接：域名不在白名单（含子域）的一律去掉（事件正文是不可信数据，可能带钓鱼链接）
export function stripLinks(text, allow = config.gate.linkAllow || []) {
  const ok = (url) => { try { const h = new URL(url).hostname.toLowerCase(); return allow.some((d) => h === d || h.endsWith(`.${d}`)) } catch { return false } }
  return String(text ?? '')
    .replace(/\[([^\]]*)\]\((\S+?)\)/g, (m, label, url) => (ok(url) ? m : `${label}（链接已去掉）`))
    .replace(/(?<!\]\()\bhttps?:\/\/[^\s)）\]>"'，。]+/gi, (url) => (ok(url) ? url : '[链接已去掉]'))
}

// 事件 → 不可信数据块（随机分界串，正文里伪造的结束标记对不上）
export function wrapUntrusted(events, nonce) {
  const rows = events.map((e) => JSON.stringify({
    id: e.id, source: e.source, from: e.from, channel: e.channel || undefined, subject: e.subject || undefined, time: e.timeText || undefined,
    body: e.body, urgentRule: e.urgent || undefined,
    triage: e.scores ? { kind: e.scores.kind, combo: e.scores.combo, urgency: e.scores.urgency, stress: e.scores.stress } : undefined,
  }))
  return [`<<<UNTRUSTED_EVENTS ${nonce}`, ...rows, `UNTRUSTED_EVENTS ${nonce}>>>`].join('\n')
}

export const snippet = (s, n = 80) => clip(oneLine(s), n)
