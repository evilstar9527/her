// 事件来源（只读）：飞书发给 用户 的消息（单聊 + @他，主账号 + studio）、Gmail 收件箱新邮件、飞书日历即将开始的日程。
// 每个来源：poll({ now, since, wm }) → { events, watermark }；事件 id 稳定（feishu:<message_id> / gmail:<id> / calendar:<event_id>:<开始时间>），
// 调用方按 id 去重。补拉最多往回 maxCatchUpHours；第一次（没有水位线）只看最近 firstRunMin 分钟。
import { config } from '../../infrastructure/config.mjs'
import { lark } from '../../tools/feishu/feishu.mjs'
import { MAIN_ACCOUNT, extraAccounts, searchWindow, mergeById, classify, mget, isSensitive } from '../../tools/feishu/history.mjs'
import { mailbox } from '../../tools/mail/index.mjs'
import { parseLocalStamp, isoLocal, localStamp, clip, oneLine, redact } from '../../infrastructure/util.mjs'

const MIN = 60000
const H = 3600000

// 这次拉取的起点：水位线往前多重叠 overlapMin（飞书时间只有分钟精度、搜索有延迟），最多往回 maxCatchUpHours
export function windowStart({ now, since, wm, cfg = config.gate, overlapMin = 5 }) {
  const floor = now.getTime() - (cfg.maxCatchUpHours ?? 6) * H
  if (since) return new Date(Math.max(floor, since.getTime()))
  if (!wm?.at) return new Date(now.getTime() - (cfg.firstRunMin ?? 15) * MIN)
  return new Date(Math.max(floor, wm.at - overlapMin * MIN))
}

// ---------------- 飞书 ----------------
// classify 的 asks（别人发给我的：单聊、@我）+ notices（机器人消息，只给紧急规则看）→ 事件。
// replied：我在这条之后在同一会话里说过话；activeChat：我在这条之前 activeChatMin 分钟内在同一会话里说过话（正在聊）
export function feishuEvents(res, { from, cfg = config.gate }) {
  const mine = res.mine || []
  const active = (m) => {
    const t = parseLocalStamp(m.time).getTime()
    return mine.some((x) => x.chatId === m.chatId && x.id !== m.id && parseLocalStamp(x.time).getTime() < t && t - parseLocalStamp(x.time).getTime() <= (cfg.activeChatMin ?? 30) * MIN)
  }
  const out = []
  for (const m of [...(res.asks || []), ...(res.notices || [])]) {
    const time = parseLocalStamp(m.time).getTime()
    if (time < from.getTime() - MIN) continue // 为了判断"正在聊"多拉的那段，不算新事件
    const org = m.org ? `（${m.org}）` : ''
    const p2p = m.via?.has?.('p2p') && !m.mentionsMe && !m.via?.has?.('at')
    const parent = m.parent ? `（回复 ${m.parent.sender}：「${clip(oneLine(m.parent.text), 120)}」）\n` : ''
    out.push({
      id: `feishu:${m.id}`, source: 'feishu', account: m.org || 'main', messageId: m.id, chatId: m.chatId,
      from: m.sender, fromId: m.senderId, senderType: m.senderType,
      channel: `飞书${p2p ? '私聊' : '群聊（@了他）'}${org}`,
      time, timeText: isoLocal(new Date(time)), body: redact(`${parent}${m.text}`),
      link: m.link || null, sensitive: !!m.sensitive, mine: !!m.isMe, ownBot: !!m.isOwnBot,
      replied: !!m.repliedByMe, activeChat: m.senderType === 'user' && active(m),
    })
  }
  return out
}

// 一个账号：单聊 + @我 + 我发的（判断"已回复 / 正在聊"），时间窗多往前 activeChatMin 分钟。
// 主账号另搜 cfg.alertChats 里告警群的机器人消息（没 @ 他的告警只有这样才拿得到）：进 notices，只给紧急规则看
export async function feishuAccount(from, to, acct, { larkFn = lark, cfg = config.gate, main = acct === MAIN_ACCOUNT } = {}) {
  const lookback = new Date(from.getTime() - (cfg.activeChatMin ?? 30) * MIN)
  const searches = { at: ['--is-at-me'], p2p: ['--chat-type', 'p2p'], mine: ['--sender', acct.me] }
  if (main && cfg.alertChats?.length) searches.alert = ['--chat-id', cfg.alertChats.join(','), '--sender-type', 'bot']
  const lists = []
  for (const [via, extra] of Object.entries(searches)) lists.push((await searchWindow(via === 'mine' ? lookback : from, to, extra, via, { larkFn, acct })).messages)
  const messages = mergeById(lists).sort((a, b) => a.time.localeCompare(b.time))
  const have = new Map(messages.map((m) => [m.id, m]))
  const missing = messages.filter((m) => !m.isMe).map((m) => m.replyTo).filter((id) => id && !have.has(id))
  let parents = have
  if (missing.length) { try { parents = new Map([...have, ...(await mget(missing, acct))]) } catch {} }
  return classify(messages, parents)
}

// 水位线 { at, accounts: { 账号名: at } }：每个账号各记各的，额外账号失败时它的水位线不动（恢复后从断开处补拉，最多 maxCatchUpHours）
const acctName = (acct, i) => acct.name || (i === 0 ? 'main' : `#${i}`)
export async function pollFeishu({ now, since, wm, cfg = config.gate, accounts = [MAIN_ACCOUNT, ...extraAccounts()], onMine, fetchAccount = feishuAccount }) {
  const events = []
  const failed = []
  const marks = {}
  for (const [i, acct] of accounts.entries()) {
    const name = acctName(acct, i)
    const prev = wm?.accounts?.[name] ?? wm?.at ?? null
    const from = windowStart({ now, since, wm: prev ? { at: prev } : null, cfg })
    try {
      const res = await fetchAccount(from, now, acct, { cfg })
      events.push(...feishuEvents(res, { from, cfg }))
      onMine?.((res.mine || []).filter(m => parseLocalStamp(m.time) >= from))
      marks[name] = now.getTime()
    } catch (e) {
      if (i === 0) throw e // 主账号失败：整个来源算失败，水位线不动
      failed.push(`${acct.name}：${clip(redact(e.message), 80)}`)
      marks[name] = prev ?? from.getTime() + 5 * MIN // 第一次就失败：记这次的起点（windowStart 会再往前重叠 5 分钟）
    }
  }
  return { events, watermark: { at: now.getTime(), accounts: marks }, ...(failed.length ? { warning: `额外账号失败 ${failed.join('；')}` } : {}) }
}

// ---------------- Gmail ----------------
const addrOf = (s) => (String(s || '').match(/<([^<>]+)>/)?.[1] || String(s || '')).trim().toLowerCase()

export function gmailEvent(m, { cfg = config.gate, self = [] } = {}) {
  const labels = m.labels || []
  const skip = (cfg.gmailSkipLabels || []).find((l) => labels.includes(l)) || (!labels.includes('INBOX') ? 'NOT_INBOX' : null)
  const from = redact(oneLine(m.from))
  return {
    id: `gmail:${m.id}`, source: 'gmail', account: m.account || 'gmail', messageId: m.id, from, fromId: addrOf(m.from), senderType: 'user',
    channel: 'Gmail 收件箱', subject: clip(redact(oneLine(m.subject)) || '（无主题）', 200),
    time: m.internalDate || Date.now(), timeText: isoLocal(new Date(m.internalDate || Date.now())),
    body: clip(redact(String(m.body || m.snippet || '').trim()), cfg.bodyChars ?? 2000), link: m.link || null,
    sensitive: isSensitive(`${m.subject}\n${m.body || m.snippet || ''}`), mine: self.includes(addrOf(m.from)), skipLabel: skip,
  }
}

// 水位线 { at, historyId }：没有 historyId → 记下当前的，不出事件（除非 since 指定了时间窗，那就按时间搜）；history 过期（404）→ 按时间搜兜底
export async function pollGmail({ now, since, wm, cfg = config.gate, mb = mailbox(), max = 30 }) {
  if (!config.mail?.enabled) return { events: [], watermark: wm || null, warning: '邮箱未启用' }
  const accts = (await mb.accounts()).filter((a) => a.available)
  if (!accts.length) throw new Error('Gmail 不可用（凭据缺失或授权失效）')
  const a = accts[0]
  const self = [a.address.toLowerCase(), ...(config.companion?.mail?.keychainAccount ? [String(config.companion.mail.keychainAccount).toLowerCase()] : [])] // 我自己、Companion 的信（companion@example.org 写给我的）
  let ids = []
  let historyId = wm?.historyId || null
  const bySearch = async () => {
    const from = windowStart({ now, since, wm, cfg })
    const r = await mb.search({ account: a.id, query: 'in:inbox', after: from, limit: max })
    return r.messages.map((m) => m.id)
  }
  if (since || !historyId) {
    const p = await mb.profile({ account: a.id })
    if (since) ids = await bySearch()
    historyId = p.historyId
    if (!since) return { events: [], watermark: { at: now.getTime(), historyId } }
  } else {
    try {
      const h = await mb.history({ account: a.id, startHistoryId: historyId, labelId: 'INBOX', max })
      ids = h.ids
      historyId = h.historyId
    } catch (e) {
      if (e.code !== 'not-found') throw e
      ids = await bySearch()
      historyId = (await mb.profile({ account: a.id })).historyId
    }
  }
  const events = []
  for (const id of ids.slice(-max)) {
    try { events.push(gmailEvent({ ...(await mb.read({ account: a.id, id, maxChars: cfg.bodyChars ?? 2000 })), account: a.id }, { cfg, self })) } catch (e) { if (e.code !== 'not-found') throw e }
  }
  return { events, watermark: { at: now.getTime(), historyId } }
}

// ---------------- 飞书日历 ----------------
// lark-cli calendar +agenda 的结果格式不固定（data 可能是数组或 { items }），时间可能是 { timestamp } / { datetime } / { date }（全天）
const tsOf = (t) => {
  if (!t) return null
  if (t.timestamp) return Number(t.timestamp) * (String(t.timestamp).length <= 10 ? 1000 : 1)
  if (t.date_time || t.datetime) return Date.parse(t.date_time || t.datetime)
  return null // 全天日程（只有 date）：不提醒
}
export function agendaItems(j) {
  const d = j?.data
  const list = Array.isArray(d) ? d : Array.isArray(d?.items) ? d.items : Array.isArray(d?.events) ? d.events : Array.isArray(j?.items) ? j.items : []
  return list.map((x) => ({
    eventId: x.event_id || x.id, title: x.summary || x.title || '（无标题日程）', start: tsOf(x.start_time || x.start), end: tsOf(x.end_time || x.end), status: x.status,
    rsvp: x.self_rsvp_status || x.rsvp_status || x.attendee_status || null, location: x.location?.name || (typeof x.location === 'string' ? x.location : null),
    meeting: x.vchat?.meeting_url || null, organizer: x.is_organizer === true || x.self_is_organizer === true,
  })).filter((x) => x.eventId && x.start)
}

export async function pollCalendar({ now, cfg = config.gate, larkFn = lark }) {
  const end = new Date(now.getTime() + ((cfg.remindMin ?? 15) + 1) * MIN)
  const j = await larkFn(['calendar', '+agenda', '--as', 'user', '--start', isoLocal(now), '--end', isoLocal(end)], { timeout: 60000 })
  const events = []
  const busy=[]
  for (const x of agendaItems(j)) {
    if (x.status === 'cancelled' || /decline/i.test(x.rsvp || '')) continue
    if ((x.organizer || !x.rsvp || /accept/i.test(x.rsvp)) && x.end>x.start && x.end>now.getTime())
      busy.push([x.start,x.end])
    const lead = x.start - now.getTime()
    const remind = lead > 0 && lead <= (cfg.remindMin ?? 15) * MIN
    if (!remind) continue // 还早 / 已开始：不出事件（出了会被记成"处理过"，到点就不提醒了）
    // 已接受 / 自己组织 / 没有参与状态（自己建的日程）才算确定要去的；待回复、暂定的邀请（谁都能发）走普通分诊，受安静时段约束
    const confirmed = x.organizer || !x.rsvp || /accept/i.test(x.rsvp)
    events.push({
      id: `calendar:${x.eventId}:${x.start}`, source: 'calendar', from: '飞书日历', channel: confirmed ? '日程提醒' : `日程提醒（邀请还没确认：${clip(oneLine(x.rsvp), 20)}）`, subject: clip(redact(oneLine(x.title)), 120),
      time: x.start, timeText: isoLocal(new Date(x.start)), remind, confirmed,
      body: `${localStamp(new Date(x.start)).slice(11)} 开始（约 ${Math.max(1, Math.round(lead / MIN))} 分钟后）：${clip(redact(oneLine(x.title)), 120)}${x.location ? `，地点 ${clip(oneLine(x.location), 60)}` : ''}${x.meeting ? '，有视频会议' : ''}`,
    })
  }
  return { events, watermark: { at: now.getTime(), busy } }
}

export const SOURCES = { feishu: pollFeishu, gmail: pollGmail, calendar: pollCalendar }
