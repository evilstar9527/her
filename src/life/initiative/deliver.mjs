import {deferCare} from '../presence.mjs'
// 主动引擎的发送（事件提醒和主动关心共用一条路）：暂停复核 → 在 gate/state.json 锁里用同一套限流复核并预留名额（reserveCheck）→
// 飞书卡片（或邮件，只有主动关心能走）→ 失败退回名额 → 登记卡片（事件提醒的反馈）→ 语音 → 日记。
// 返回 { blocked } | { error } | { sent: true, cardId, voice? }
import crypto from 'node:crypto'
import { sendCard } from '../../tools/feishu/feishu.mjs'
import { clip, oneLine, redact, log } from '../../infrastructure/util.mjs'
import { loadCard, cardFile, charName } from '../../mind/persona.mjs'
import { portraitKey } from '../../tools/feishu/portrait.mjs'
import { sendMail } from '../../tools/mail/outbound.mjs'
import { companionNote } from '../../memory/journal.mjs'
import { voiceOn, speak } from '../../tools/feishu/voice.mjs'
import { reserveCheck, batchUrgent, senderKey, snippet, nightOf } from './rules.mjs'
import { cardMarkdown, SOURCE_NAME } from './compose.mjs'
import { updateGateState, bumpDay } from './state.mjs'

// item：{ kind: 'event', d, events } | { kind: 'care', d, ev }（d 是 normalizeCompose / normalizeCare 的结果）
// ctx：{ now, t（这一轮的时刻）, sendAt（复核用：t + 实际耗时）, cfg, companionCfg, stateFile, root, deps, companionState }
export async function deliver({ kind, d, events = [], ev = null }, { now, t, sendAt = t, cfg, companionCfg, stateFile, root, deps = {}, companionState }) {
  const care = kind === 'care'
  if (care && deferCare(sendAt)) return { blocked:'busy' }
  if (companionState().paused) return { blocked: 'paused' }
  const urgent = care ? false : batchUrgent(events) // 紧急原因（calendar-soon / alert / boss-urgent）或 false
  const entry = {
    id: `${t}-${process.pid}-${crypto.randomBytes(3).toString('hex')}`, at: t, kind, eventIds: d.eventIds || [], urgent, text: clip(d.text, 300), pending: true,
    ...(care ? { channel: d.channel, subject: d.subject || null, reason: d.reason, mode: ev.mode } : {}),
  }
  // 预留：同一次 state 锁里复核并登记（已提醒 / 今晚已提醒睡觉），两个进程同时到这里也只有一个发
  const night = nightOf(now, cfg.quietHours)
  let prevNight = null
  const blocked = updateGateState((s) => {
    const why = reserveCheck(s, care ? { kind, mode: ev.mode, activeRecently: ev.activeRecently } : { kind, eventIds: entry.eventIds, urgent }, { now: sendAt, cfg, pcfg: companionCfg.proactive })
    if (why) return why
    s.sent.push(entry)
    for (const id of entry.eventIds) s.notified[id] = t
    if (care && ev.mode === 'sleep') { s.care ||= {}; prevNight = s.care.sleepReminderNight ?? null; s.care.sleepReminderNight = night }
    return null
  }, stateFile)
  if (blocked) return { blocked }

  const name = charName(loadCard(cardFile(root, companionCfg)).card)
  let cardId = null, error = null
  try {
    if (care && d.channel === 'email') {
      if (!(await (deps.sendMail || sendMail)({ subject: d.subject, text: d.text }))) throw new Error('邮件没发出去')
    } else {
      // 事件提醒：重试同一批事件时飞书按 uuid 去重；主动关心按这一轮的时刻
      const uuidSalt = care ? String(t) : `gate-${crypto.createHash('sha1').update(entry.eventIds.join(',')).digest('hex').slice(0, 16)}`
      const title = care && d.subject ? `${name} · ${d.subject}` : name
      const r = await (deps.sendFeishu || (async (title, md, o) => sendCard(title, md, { template: 'carmine', icon: await portraitKey(), ...o })))(title, care ? d.text : cardMarkdown(d.text, events), { uuidSalt })
      cardId = (Array.isArray(r) ? r[0] : r?.message_id) || null
    }
  } catch (e) { error = clip(redact(e.message), 160) }
  if (error) {
    log(`${care ? 'Companion 主动消息' : 'gate 事件提醒'}发送失败：${error}`)
    updateGateState((s) => { // 退回预留的名额
      s.sent = s.sent.filter((x) => x.id !== entry.id)
      for (const id of entry.eventIds) if (s.notified[id] === t) delete s.notified[id]
      if (care && ev.mode === 'sleep' && s.care?.sleepReminderNight === night) s.care.sleepReminderNight = prevNight
    }, stateFile)
    return { error }
  }
  // 事件提醒的卡片登记到 cards：用户 回复"有用 / 没必要"是反馈。主动关心不登记（回复它 = 和 Companion 聊天，交给私聊会话）
  const cardRec = care ? null : { at: t, eventIds: entry.eventIds, urgent, events: events.map((e) => ({ id: e.id, source: e.source, sender: senderKey(e), from: clip(oneLine(e.from), 40), kind: e.scores?.kind || null, combo: e.scores?.combo ?? null, snippet: snippet(e.subject || e.body, 80) })) }
  updateGateState((s) => {
    const x = s.sent.find((y) => y.id === entry.id)
    if (x) { delete x.pending; if (cardId) x.cardId = cardId }
    if (cardRec && cardId) s.cards[cardId] = cardRec
    if (!care) bumpDay(s, now, 'sent')
  }, stateFile)
  log(care ? `Companion 主动消息已发（${d.channel}${ev.mode === 'sleep' ? '，睡觉提醒' : ''}）「${clip(oneLine(d.text), 60)}」——${d.reason}` : `gate Companion 发了事件提醒（${events.map((e) => e.id).join(', ')}）「${clip(oneLine(d.text), 60)}」——${d.reason}`)

  // 语音：配置允许（companion.voice.proactive）、没关语音（/companion voice off）、这条适合念（事件由 Companion 判断，主动关心的飞书消息都念）；额度在 synthesize 里管。
  // 失败只记日志：卡片已送达，不算失败、不重试、不退名额。语音回复到那张卡片上（回复语音时能顺着找到卡片）
  let voice = null
  if (d.voice && (cardId || care) && companionCfg.voice?.proactive && voiceOn(companionCfg.voice, companionState())) {
    try {
      const v = await (deps.sendVoice || ((text, o) => speak(text, o)))(d.text, { replyTo: cardId, uuidSalt: care ? `proactive-${t}` : `gate-${entry.id}` })
      voice = 'sent'
      const vid = v?.message?.message_id || null
      if (cardRec && vid) updateGateState((s) => { s.cards[vid] = cardRec }, stateFile) // 回复语音也算回复这张卡片（反馈）
    } catch (e) { voice = 'failed'; log(`主动消息的语音没发出去（卡片已送达）：${redact(e.message)}`) }
  }
  // 日记：主动关心记内容（来自程序自己的信号）；事件提醒不记内容（Companion 的话和理由都来自外部消息，日记会进私聊会话的系统提示，带内容就是二次注入的通道）
  const srcs = [...new Set(events.map((e) => SOURCE_NAME[e.source] || e.source))].join('、')
  const diary = care
    ? `主动${d.channel === 'email' ? `给 用户 写了封信「${d.subject}」` : '在飞书找了 用户'}：「${clip(oneLine(d.text), 80)}」——${d.reason}`
    : `因为 ${events.length} 条新${urgent ? '紧急' : ''}事件（${srcs}）主动在飞书告知了用户`
  try { await (deps.note || ((text) => companionNote({ kind: 'diary', text }, { root, now })))(diary) } catch (e) { log(`Companion 日记写入失败：${e.message}`) }
  return { sent: true, cardId, ...(voice ? { voice } : {}) }
}
