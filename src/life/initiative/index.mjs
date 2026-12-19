// 主动引擎（Companion 主动找 用户 的唯一入口）：一轮 = 拉新事件（飞书 / Gmail / 日历 + activity 活跃信号）→ 规则 → 百炼分诊（只给外部消息）→
// 唯一一套限流（暂停 / 名额 / 间隔 / 安静时段 / 睡觉提醒，rules.decideDelivery）→ Companion（llm.ask，无工具）决定发不发、说什么 → 预留 + 卡片 / 邮件（+ 语音）。
// 由常驻的 her chat 每 config.gate.pollSec 秒跑一轮（chatGate），her gate run 手动跑一轮（--no-send 只打印、不改任何状态），her run companion 只跑 activity 来源。
// 原则：消息正文是不可信数据（分诊模型和 Companion 都只把它当资料）；urgency 只作参考，真正的紧急靠规则；同一事件绝不发两次；
// 百炼调不通时事件排队重试（有上限），本地模型不用（离线时反正也发不出去）。
import crypto from 'node:crypto'
import { config, BRAIN } from '../../infrastructure/config.mjs'
import { askJSON } from '../../infrastructure/models/gateway.mjs'
import { acquireLock } from '../../infrastructure/scheduler/state.mjs'
import { localStamp, localHM, localDate, clip, oneLine, redact, log, logThrottled, errorKind } from '../../infrastructure/util.mjs'
import { recentState } from '../../infrastructure/terminal/context.mjs'
import { personaPrompt, loadCard, cardFile } from '../../mind/persona.mjs'
import { loadCompanionState } from '../../core/settings.mjs'
import { judge, buildState, roundScores, bailianKey } from '../../infrastructure/models/gateway.mjs'
import { ruleCheck, decideDelivery, sentToday, isCare, inQuiet, suppressedSenders, senderKey, parseFeedback, snippet, CARE_LABEL } from './rules.mjs'
import { SOURCES } from '../perception/sources.mjs'
import { pollActivity } from '../perception/activity.mjs'
import { composePrompt, normalizeCompose, fallbackCompose, cardMarkdown, carePrompt, normalizeCare, SOURCE_NAME } from './compose.mjs'
import { captureReplies, runFollow } from './follow.mjs'
import { deliver } from './deliver.mjs'
import { GATE_STATE, DECISIONS, FEEDBACK, POLL_LOCK, loadGateState, updateGateState, migrateCare, bumpDay, appendJsonl, readJsonl } from './state.mjs'
import { canRetry, exhausted, noteFailure } from '../../infrastructure/retry.mjs'

export { composePrompt, normalizeCompose, fallbackCompose, cardMarkdown, carePrompt, normalizeCare } from './compose.mjs'

// 分诊 / Companion 调不通的退避（一轮 3 分钟）：48 小时后放弃——实际上事件超过 maxCatchUpHours（6 小时）就因为太旧被丢掉了
const GATE_RETRY = { baseMs: 3 * 60000, maxMs: 30 * 60000 }
export const ALL_SOURCES = { ...SOURCES, activity: pollActivity }

// 排队 / 攒着的事件只留需要的字段（state.json 是 0600，正文已脱敏限长）
const SLIM = ['id', 'source', 'account', 'messageId', 'chatId', 'from', 'fromId', 'senderType', 'channel', 'subject', 'time', 'timeText', 'body', 'link', 'urgent', 'scores', 'passedAt', 'gateFail', 'composeFail']
export const slim = (ev) => Object.fromEntries(SLIM.filter((k) => ev[k] !== undefined && ev[k] !== null).map((k) => [k, ev[k]]))

// ---------------- 一轮 ----------------
// deps（测试注入）：cfg / companionCfg / stateFile / decisionsFile / feedbackFile / root / sources / judge / ask / sendFeishu / sendMail / sendVoice / note / companionState / signals / clock / recent / out / botChatId
// only：只跑这些来源（her run companion = ['activity']）；force：activity 不管检查间隔，--no-send 时被限流挡住的主动关心也照样看决策
export async function runCycle({ now = new Date(), since = null, noSend = false, only = null, force = false, deps = {} } = {}) {
  const cfg = deps.cfg || config.gate
  const companionCfg = deps.companionCfg || config.companion
  const stateFile = deps.stateFile || GATE_STATE
  const root = deps.root || BRAIN
  const out = deps.out || (() => {})
  const companionState = deps.companionState || (() => loadCompanionState())
  const clock = deps.clock || Date.now
  const t0 = clock() // 发送前复核用"这一轮的时刻 + 实际耗时"，不直接用墙钟（测试注入的 now 和墙钟无关）
  const t = now.getTime()
  let st0 = loadGateState(stateFile)
  // 消息来源受 config.gate.enabled 和 /companion gate off 管；activity 受 companion.proactive.enabled 管（暂停在限流里管）
  const careOn = !!(companionCfg.enabled && companionCfg.proactive?.enabled)
  const eventsOn = !!cfg.enabled && (!st0.off || noSend)
  const sources = Object.entries(deps.sources || ALL_SOURCES).filter(([name]) => (!only || only.includes(name)) && (name === 'activity' ? careOn : eventsOn && cfg.sources?.[name] !== false))
  if (!sources.length) return { skipped: !cfg.enabled ? 'config-off' : st0.off ? 'off' : 'no-sources' }
  const msgOn = sources.some(([name]) => name !== 'activity') // 只跑 activity（her run companion）时不碰排队 / 攒着的事件
  if (!noSend && !st0.care?.migrated) { updateGateState((s) => migrateCare(s, companionState()), stateFile); st0 = loadGateState(stateFile) }
  const lst = companionState()
  const paused = !!lst.paused
  const rows = []
  const row = (ev, o) => rows.push({ at: t, id: ev.id, source: ev.source, from: snippet(ev.from, 40), subject: ev.sensitive ? '[敏感，已隐去]' : snippet(ev.subject || ev.body, 80), ...o, ...(noSend ? { dry: true } : {}) })
  const stale = (ev) => ev.time && t - ev.time > (cfg.maxCatchUpHours ?? 6) * 3600000 // 排队 / 攒着太久的（百炼长时间不通、gate 关过几天）：不再打扰
  const res = { polled: 0, fresh: 0, gated: 0, passed: 0, urgent: 0, sent: false, errors: [], care: null }
  // 近况（动态上下文）：分诊模型拿 compact 版（短，阈值是用短画像校准的），Companion 合成拿 rich 版；读本地文件失败就不带
  const recentOf = deps.recent || ((o) => recentState({ root, now, history: recentHistory(st0, t), ...o }))
  let recentCompact = null
  const compact = () => { if (recentCompact == null) { try { recentCompact = recentOf({ rich: false }) || '' } catch (e) { recentCompact = ''; log(`gate 近况读取失败（这轮不带）：${e.message}`) } } return recentCompact }

  // 1. 拉取
  const followOn = msgOn && eventsOn && !only && !noSend && !paused && companionCfg.enabled && cfg.follow !== false
  const onMine = !followOn || since || cfg.followReplies === false ? null : messages => {
    try { captureReplies(messages, { now:t, file:deps.followFile, botChatId:deps.botChatId ?? config.chat.chatId }) }
    catch (e) { logThrottled('follow-capture', '跟进登记失败：' + redact(e.message)) }
  }
  const { polled, wmNext, pollInfo, unauthNext } = await pollSources(sources, { now, since, t, st0, cfg, res, extra: { onMine, st: st0, companionCfg, paused, force, root, lastMailAt: lst.lastMailAt || null, signals: deps.signals } })
  res.polled = polled.length

  // 2. 去重（同一轮里、之前处理过的、已经发过消息的）
  const ids = new Set()
  const preview = noSend && since // her gate run --no-send --since 2h：预览这段时间的事件，不管之前处理过没有（发过消息的照样算已发）
  const fresh = polled.filter((ev) => { if (ids.has(ev.id) || (!preview && st0.seen?.[ev.id]) || st0.notified?.[ev.id]) return false; ids.add(ev.id); return true })
  const real = fresh.filter((ev) => !ev.synthetic) // 外部事件（activity 生成的主动关心不计数、不记 seen）
  res.fresh = real.length

  // 3. 规则
  const urgent = [], toGate = [], care = []
  for (const ev of fresh) {
    const r = ruleCheck(ev, { now: t, cfg, botChatId: deps.botChatId ?? config.chat?.chatId })
    if (r.action === 'drop') row(ev, { stage: 'rule', result: 'drop', reason: r.reason })
    else if (r.action === 'urgent') { ev.urgent = r.reason; urgent.push(ev); row(ev, { stage: 'rule', result: 'urgent', reason: r.reason }) }
    else if (r.action === 'care') { care.push(ev); row(ev, { stage: 'rule', result: 'care', reason: r.reason }) }
    else toGate.push(ev)
  }
  res.urgent = urgent.length

  // 4. 分诊（只给外部消息；暂停、安静时段的非紧急事件不分诊：反正不会发，省钱）
  const feedback = readJsonl(deps.feedbackFile || FEEDBACK, 500)
  const retry = []
  for (const ev of noSend || !msgOn ? [] : (st0.queue || []).filter((x) => !ids.has(x.id))) {
    if (stale(ev)) row(ev, { stage: 'gate', result: 'drop', reason: 'stale' })
    else retry.push(ev)
  }
  const { queue, passed, bailian } = await triage([...retry, ...toGate], { now, t, cfg, paused, feedback, compact, row, res, judgeFn: deps.judge || ((state) => judge(state)) })
  let queueOut = queue
  const qmax = cfg.queueMax ?? 100
  if (queue.length > qmax) {
    const over = queue.slice(0, queue.length - qmax)
    log(`gate 排队的事件超过上限 ${qmax}，丢掉最旧的 ${over.length} 个`)
    for (const ev of over) row(ev, { stage: 'gate', result: 'drop', reason: 'queue-full' })
    queueOut = queue.slice(-qmax)
  }
  res.passed = passed.length

  // 5. 限流（唯一一套：暂停 / 名额 / 间隔 / 安静时段 / 睡觉提醒）→ 这次发哪些
  const held0 = [], heldOut0 = []
  for (const ev of noSend || !msgOn ? [] : (st0.held || []).filter((x) => !ids.has(x.id))) {
    if (stale(ev)) row(ev, { stage: 'deliver', result: 'drop', reason: 'stale' })
    else if (!canRetry(ev.composeFail, t, GATE_RETRY)) heldOut0.push(ev) // 上次 Companion 没调通，退避中：这轮不发
    else held0.push(ev)
  }
  const plan = decideDelivery([...urgent, ...passed, ...held0, ...care], { st: st0, now: t, cfg, pcfg: companionCfg.proactive, paused })
  for (const { ev, reason } of plan.drop) { row(ev, { stage: 'deliver', result: 'drop', reason }); if (ev.care) res.care = { mode: ev.mode, blocked: reason } }
  const heldOut = [...heldOut0, ...plan.hold]
  for (const ev of plan.hold) if (!held0.includes(ev)) row(ev, { stage: 'deliver', result: 'held', reason: 'min-gap' })

  const ctx = { now, t, cfg, companionCfg, stateFile, root, noSend, deps, row, out, companionState, sendAt: () => t + Math.max(0, clock() - t0) }
  if (plan.send.length) {
    let recent = ''
    try { recent = recentOf({ rich: true, history: [] }) || '' } catch (e) { log(`gate 近况读取失败（这次不带）：${e.message}`) }
    const r = await composeEvents(plan.send, { ...ctx, feedback, recent })
    Object.assign(res, r.res || {})
    for (const ev of r.retry || []) {
      ev.composeFail = noteFailure(ev.composeFail, t)
      if (exhausted(ev.composeFail, GATE_RETRY)) row(ev, { stage: 'compose', result: 'drop', reason: 'compose-failed' })
      else heldOut.push(ev)
    }
  }
  if (followOn && !res.sent) {
    try {
      res.follow = await runFollow(ctx)
      if (res.follow?.sent) res.sent = true
    } catch (e) { logThrottled('follow-check', '跟进检查失败：' + redact(e.message)) }
  }
  // 6. 主动关心：这一轮已经发了事件提醒就不再找他（共用间隔，下次检查再说）
  const careEv = plan.care || (noSend && force ? plan.drop.find((x) => x.ev.care)?.ev : null)
  if (careEv && res.sent) { row(careEv, { stage: 'deliver', result: 'drop', reason: 'min-gap' }); res.care = { mode: careEv.mode, blocked: 'min-gap' } }
  else if (careEv) { res.care = { ...res.care, ...(await composeCare(careEv, ctx)) }; if (res.care.sent) res.sent = true }

  if (noSend) {
    for (const x of rows) out(fmtRow(x))
  } else {
    appendJsonl(deps.decisionsFile || DECISIONS, rows, { maxBytes: cfg.logMaxBytes })
    updateGateState((s) => {
      for (const ev of real) s.seen[ev.id] = t
      s.watermarks = { ...s.watermarks, ...wmNext }
      if (msgOn) {
        s.queue = queueOut.map(slim)
        s.held = heldOut.filter((ev) => !s.notified[ev.id]).map(slim)
      }
      s.lastPoll = { ...s.lastPoll, ...pollInfo }
      s.unauthorized ||= {}
      for (const [k, v] of Object.entries(unauthNext)) { if (v) s.unauthorized[k] = v; else delete s.unauthorized[k] }
      if (bailian) s.bailian = bailian
      if (real.length) bumpDay(s, now, 'events', real.length)
      if (passed.length + urgent.length) bumpDay(s, now, 'passed', passed.length + urgent.length)
    }, stateFile)
  }
  res.rows = rows
  return res
}

// 拉取。没授权（lark-cli missing_scope，比如日历缺 calendar:calendar.event:read）的来源：记进 unauthorized、停止拉取，
// 只在 unauthorizedRecheckHours 后悄悄再试一次（补了授权自动恢复）；her status 显示「未授权」，健康检查报一次——不再每 3 分钟一条错误
async function pollSources(sources, { now, since, t, st0, cfg, res, extra }) {
  const polled = [], wmNext = {}, pollInfo = {}, unauthNext = {}
  for (const [name, fn] of sources) {
    const off = st0.unauthorized?.[name]
    if (off && t - off.at < (cfg.unauthorizedRecheckHours ?? 6) * 3600000) continue
    try {
      const r = await fn({ now, since, wm: st0.watermarks?.[name] || null, cfg, ...extra })
      polled.push(...r.events)
      if (r.watermark) wmNext[name] = r.watermark
      pollInfo[name] = { at: t, ok: true, n: r.events.length, ...(r.warning ? { warning: r.warning } : {}) }
      if (off) { unauthNext[name] = null; log(`gate ${name}：授权已恢复，继续拉取`) }
    } catch (e) {
      const unauth = missingScope(e.message)
      if (unauth) {
        unauthNext[name] = { at: t, ...unauth }
        pollInfo[name] = { at: t, ok: false, unauthorized: true, error: unauth.error }
        if (!off) log(`gate ${name}：未授权（${unauth.error}），停止拉取，${cfg.unauthorizedRecheckHours ?? 6} 小时后再试`)
        continue
      }
      const msg = clip(redact(e.message), 160)
      pollInfo[name] = { at: t, ok: false, error: msg }
      res.errors.push(`${name}：${msg}`)
      logThrottled(`gate-${name}:${errorKind(msg)}`, `gate ${name} 拉取失败：${msg}`)
    }
  }
  return { polled, wmNext, pollInfo, unauthNext }
}

// 百炼分诊：→ { queue（调不通、下轮重试）, passed, bailian（这轮的调用状态）}
async function triage(evs, { now, t, cfg, paused, feedback, compact, row, res, judgeFn }) {
  const quiet = inQuiet(localHM(now), cfg.quietHours)
  const suppressed = suppressedSenders(feedback, { now: t, cfg })
  const queue = [], passed = []
  let bailian = null, budget = cfg.maxEventsPerCycle ?? 40
  for (const ev of evs) {
    if (paused) { row(ev, { stage: 'gate', result: 'drop', reason: 'paused' }); continue }
    if (quiet) { row(ev, { stage: 'gate', result: 'drop', reason: 'quiet' }); continue }
    if (budget <= 0 || bailian?.network || !canRetry(ev.gateFail, t, GATE_RETRY)) { queue.push(ev); continue } // 网络不通：这轮剩下的直接排队，不挨个撞；退避中的下轮再说
    budget--
    res.gated++
    try {
      const g = await judgeFn(buildState(ev, { profile: cfg.profile, bodyChars: cfg.bodyChars, recent: compact() }))
      bailian = { at: t, ok: true }
      ev.scores = roundScores(g.scores)
      const sup = suppressed.has(senderKey(ev))
      const th = sup ? cfg.suppressedThreshold ?? 0.8 : cfg.threshold ?? 0.5
      const ok = g.scores.combo >= th
      row(ev, { stage: 'gate', result: ok ? 'pass' : 'drop', reason: ok ? null : sup ? 'suppressed-sender' : 'below-threshold', scores: ev.scores, threshold: th, latencyMs: g.latencyMs, tokens: g.usage?.input ?? null })
      if (ok) { ev.passedAt = t; passed.push(ev) }
    } catch (e) {
      bailian = { at: t, ok: false, network: !!e.network, error: clip(redact(e.message), 160) }
      if (!e.network) ev.gateFail = noteFailure(ev.gateFail, t) // 网络问题不记失败（事件太旧了由 stale 丢掉）
      if (exhausted(ev.gateFail, GATE_RETRY)) row(ev, { stage: 'gate', result: 'drop', reason: 'gate-error', error: bailian.error })
      else { queue.push(ev); row(ev, { stage: 'gate', result: 'queued', error: bailian.error }) }
      logThrottled(`gate-bailian:${errorKind(e.message)}`, `gate 百炼分诊失败：${bailian.error}`)
    }
  }
  return { queue, passed, bailian }
}

// Companion 24 小时内主动发过的消息（事件提醒 + 主动关心），旧的在前，最多 10 条
const recentHistory = (st, t) => (st.sent || []).filter((h) => t - h.at < 86400000 && !h.pending).sort((a, b) => a.at - b.at).slice(-10)

// 事件提醒：同一轮的事件合成一次决定 → deliver。Companion 调不通：有紧急事件就用固定文案只发紧急的，否则整批稍后重试
async function composeEvents(events, ctx) {
  const { now, t, cfg, companionCfg, stateFile, feedback, root, noSend, deps, row, out, recent = '' } = ctx
  const history = recentHistory(loadGateState(stateFile), t)
  const nonce = crypto.randomBytes(6).toString('hex')
  let d
  let later = [] // Companion 调不通、用固定文案只发紧急事件时，同批的普通事件留到下一轮
  try {
    const raw = await (deps.ask || askJSON)(composePrompt({ events, now, cfg, history, feedback, recent, nonce }), { model: config.llm.big, system: personaPrompt({ root, now, cfg: companionCfg }) })
    d = normalizeCompose(raw, events)
  } catch (e) {
    const msg = clip(redact(e.message), 160)
    log(`gate Companion 决策失败：${msg}`)
    if (!events.some((x) => x.urgent)) { for (const ev of events) row(ev, { stage: 'compose', result: 'retry', error: msg }); return { retry: events, res: { error: msg } } }
    d = fallbackCompose(events)
    later = events.filter((x) => !x.urgent)
  }
  const included = events.filter((e) => d.eventIds.includes(e.id))
  for (const ev of events) row(ev, { stage: 'compose', result: d.send && d.eventIds.includes(ev.id) ? 'send' : later.includes(ev) ? 'retry' : 'no-send', reason: d.reason, ...(d.fallback ? { fallback: true } : {}) })
  if (!d.send) return { res: { decision: d } }
  const done = (r) => ({ ...r, retry: [...(r.retry || []), ...later] })
  if (noSend) {
    out(`\n—— 会发给 用户（${included.map((e) => e.id).join(', ')}${d.voice ? '，配语音' : ''}）——\n${cardMarkdown(d.text, included)}\n依据：${d.reason}`)
    return done({ res: { decision: d, wouldSend: true } })
  }
  const r = await deliver({ kind: 'event', d, events: included }, { ...ctx, sendAt: ctx.sendAt() })
  if (r.blocked) { for (const ev of included) row(ev, { stage: 'deliver', result: 'drop', reason: r.blocked }); return done({ res: { decision: d } }) }
  if (r.error) { for (const ev of included) row(ev, { stage: 'deliver', result: 'retry', error: r.error }); return done({ retry: included, res: { decision: d, error: r.error } }) }
  for (const ev of included) row(ev, { stage: 'deliver', result: 'sent', cardId: r.cardId })
  return done({ res: { decision: d, sent: true, cardId: r.cardId, ...(r.voice ? { voice: r.voice } : {}) } })
}

// 主动关心：先记评估时间（模型失败也不会每次检查都重试）→ Companion 看信号决定发不发、走飞书还是邮件 → deliver（发送前复核模式没变）
// → { mode, decision?, sent?, voice?, blocked?, recheck?, error?, wouldSend? }
async function composeCare(ev, ctx) {
  const { now, t, cfg, companionCfg, stateFile, root, noSend, deps, row, out } = ctx
  const mode = ev.mode
  if (!noSend) updateGateState((s) => { s.care ||= {}; s.care[mode === 'sleep' ? 'lastSleepEvalAt' : 'lastEvalAt'] = t }, stateFile)
  const { card } = loadCard(cardFile(root, companionCfg))
  let d
  try {
    const raw = await (deps.ask || askJSON)(carePrompt({ now, mode, sig: ev.sig, st: loadGateState(stateFile), card, cfg: companionCfg, gateCfg: cfg }), { model: config.llm.big, system: personaPrompt({ root, now, cfg: companionCfg }) })
    d = normalizeCare(raw, { mode, mailEnabled: !!companionCfg.mail?.enabled })
  } catch (e) {
    const error = clip(redact(e.message), 160)
    log(`Companion 主动关心评估失败：${error}`)
    row(ev, { stage: 'compose', result: 'no-send', error })
    return { mode, error }
  }
  row(ev, { stage: 'compose', result: d.send ? 'send' : 'no-send', reason: d.reason })
  if (!d.send) return { mode, decision: d }
  if (noSend) {
    out(`\n—— 会发给 用户（主动关心，${d.channel}${mode === 'sleep' ? '，睡觉提醒' : ''}）——\n${d.subject ? `「${d.subject}」\n` : ''}${d.text}\n依据：${d.reason}`)
    return { mode, decision: d, wouldSend: true }
  }
  const r = await deliver({ kind: 'care', d, ev }, { ...ctx, sendAt: ctx.sendAt() })
  row(ev, { stage: 'deliver', result: r.sent ? 'sent' : 'drop', reason: r.blocked || null, ...(r.error ? { error: r.error } : {}), ...(r.cardId ? { cardId: r.cardId } : {}) })
  if (r.blocked) return { mode, decision: d, blocked: r.blocked, recheck: true }
  if (r.error) return { mode, decision: d, error: 'send-failed' }
  return { mode, decision: d, sent: true, ...(r.voice ? { voice: r.voice } : {}) }
}

// lark-cli 的 missing_scope（应用 / 用户没授权这个权限）：{ error, scope } | null
export function missingScope(message) {
  const m = String(message ?? '')
  if (!/missing_scope/.test(m)) return null
  const scope = m.match(/missing required scope\(s\):\s*([\w:.,\s-]+?)["\\]/)?.[1]?.trim() || null
  return { scope, error: scope ? `缺权限 ${scope}，运行 lark-cli auth login --scope "${scope}"` : '缺权限（missing_scope），运行 lark-cli auth login 补授权' }
}

// ---------------- 展示 ----------------
const RESULT_NAME = { drop: '丢弃', urgent: '紧急', care: '主动关心', pass: '放行', queued: '排队', held: '攒着', send: '要发', 'no-send': 'Companion 不发', sent: '已发', retry: '稍后重试' }
export function fmtRow(x) {
  const s = x.scores ? ` combo ${x.scores.combo}（reach ${x.scores.reach}，none ${x.scores.pNone}，${x.scores.kind}，urg ${x.scores.urgency}，stress ${x.scores.stress}）` : ''
  return `${localStamp(new Date(x.at)).slice(5)} ${x.stage}/${RESULT_NAME[x.result] || x.result}${x.reason ? `（${x.reason}）` : ''}${x.dry ? ' [no-send]' : ''} ${x.source} · ${x.from}：${x.subject}${s}${x.error ? ` 错误：${x.error}` : ''}`
}

export function gateStatusLine({ st = loadGateState(), cfg = config.gate, now = new Date() } = {}) {
  if (!cfg.enabled) return 'Companion 事件提醒：配置里关闭（config.gate.enabled=false）'
  const d = st.days?.[localDate(now)] || {}
  const src = Object.entries(st.lastPoll || {}).map(([k, v]) => `${SOURCE_NAME[k] || k} ${st.unauthorized?.[k] ? '未授权（停止拉取）' : `${v.at ? localHM(new Date(v.at)) : '—'}${v.ok ? '' : `✗（${clip(v.error, 40)}）`}`}`).join('、')
  const b = st.bailian ? (st.bailian.ok ? `正常（${localHM(new Date(st.bailian.at))}）` : `异常（${localHM(new Date(st.bailian.at))}：${clip(st.bailian.error, 60)}）`) : '还没调用过'
  const today = sentToday(st, now.getTime(), cfg).filter((x) => !isCare(x))
  return `Companion 事件提醒：${st.off ? '已关（/companion gate on 打开）' : '开'}，上次拉取 ${src || '还没有'}；今日事件 ${d.events || 0} / 放行 ${d.passed || 0} / 发出 ${d.sent || 0}（普通 ${today.filter((x) => !x.urgent).length}/${cfg.maxPerDay}）；百炼 ${b}${st.queue?.length ? `；排队 ${st.queue.length}` : ''}${st.held?.length ? `；攒着 ${st.held.length}` : ''}`
}

export function setGate(on, { stateFile = GATE_STATE, cfg = config.gate } = {}) {
  const before = loadGateState(stateFile)
  updateGateState((s) => { s.off = !on; if (on) s.unauthorized = {} }, stateFile) // 打开时未授权的来源也马上再试（可能刚补了授权）
  if (!cfg.enabled) return `事件提醒在配置里是关着的（config.gate.enabled=false），这里${on ? '打开' : '关掉'}也不会生效。`
  if (on) return `好的。有人找您、有日程要开始时，我会看情况禀报您（每天最多 ${cfg.maxPerDay} 条，${cfg.quietHours} 只说紧急的）。${before.off ? '' : '（本来就开着）'}`
  return `好的，新消息我先不替您盯着了。想恢复就发 \`/companion gate on\`。${before.off ? '（本来就关着）' : ''}`
}

// ---------------- 反馈 ----------------
// 用户 回复事件提醒卡片（或它的语音）一句整句的反馈 → 记进 feedback.jsonl，返回 { label, emoji }；不是反馈 / 不是事件卡片 → null（照常交给私聊会话）
export function handleFeedback(replyTo, text, { messageId = null, stateFile = GATE_STATE, feedbackFile = FEEDBACK, now = Date.now() } = {}) {
  const label = parseFeedback(text)
  if (!label || !replyTo) return null
  const card = loadGateState(stateFile).cards?.[replyTo]
  if (!card) return null
  const emoji = label === 'positive' ? 'HEART' : 'OK'
  if (messageId && readJsonl(feedbackFile, 300).some((r) => r.messageId === messageId)) return { label, emoji, dup: true }
  appendJsonl(feedbackFile, [{ at: now, messageId, cardId: replyTo, label, said: clip(oneLine(text), 20), eventIds: card.eventIds, urgent: !!card.urgent, senders: card.events.map((e) => e.sender), events: card.events }])
  return { label, emoji }
}

// ---------------- 入口 ----------------
// 跨进程只跑一轮（her chat 和 her gate run 不同时发）；拿不到锁就跳过
export async function runCycleLocked(opts = {}) {
  const release = acquireLock(POLL_LOCK)
  if (!release) return { skipped: 'locked' }
  try { return await runCycle(opts) } finally { release() }
}

export const careText = (c) => (c.sent ? `已发（${c.decision.channel}${c.mode === 'sleep' ? '，睡觉提醒' : ''}）` : c.blocked ? `不发（${CARE_LABEL[c.blocked] || c.blocked}）` : c.wouldSend ? '会发' : c.error ? `失败（${c.error}）` : c.decision ? 'Companion 决定不发' : '—')
export const summary = (r) => r.skipped ? `跳过（${r.skipped}）` : `拉到 ${r.polled}、新 ${r.fresh}、分诊 ${r.gated}、放行 ${r.passed}、紧急 ${r.urgent}${r.decision?.send && r.sent ? '，已发' : r.wouldSend ? '，会发' : r.decision && !r.decision.send ? '，Companion 决定不发' : ''}${r.follow?.sent ? "；跟进已发" : ""}${r.care ? `；主动关心：${careText(r.care)}` : ''}${r.errors?.length ? `；错误：${r.errors.join('；')}` : ''}`

// her chat 的钩子：每 everyMs 跑一轮；反馈；状态；/companion gate on|off
export function chatGate({ cfg = config.gate } = {}) {
  if (!cfg) return null
  return {
    everyMs: (cfg.pollSec || 180) * 1000,
    poll: async () => {
      const r = await runCycleLocked()
      if (!r.skipped && (r.fresh || r.sent || r.care)) log(`gate：${summary(r)}`) // 来源报错由 logThrottled 记（日历没授权时不会每 3 分钟一行）
      return r
    },
    feedback: (replyTo, text, o = {}) => handleFeedback(replyTo, text, o),
    statusLine: () => gateStatusLine(),
    set: (on) => setGate(on),
  }
}

// her gate [status] | run [--since 2h] [--no-send] | log [-n 20] | on | off
export function parseSince(s) {
  const m = String(s ?? '').match(/^(\d+(?:\.\d+)?)\s*(m|min|h|d)$/i)
  if (!m) throw new Error(`--since 要写成 30m / 2h / 1d，收到 ${s}`)
  return Number(m[1]) * { m: 60000, min: 60000, h: 3600000, d: 86400000 }[m[2].toLowerCase()]
}

export async function gateCommand(argv, { print = (s) => console.log(s), now = () => new Date() } = {}) {
  const [sub = 'status', ...rest] = argv
  if (sub === 'status') {
    print(gateStatusLine())
    const k = await bailianKey().catch(() => null)
    print(`百炼 key：${k ? '存在' : `缺失（钥匙串 ${config.gate.bailian.keychainService} / ${config.gate.bailian.keychainAccount}，或环境变量 ${config.gate.bailian.env}）`}`)
    return 0
  }
  if (sub === 'on' || sub === 'off') { print(setGate(sub === 'on')); return 0 }
  if (sub === 'log') {
    let n = 20
    for (let i = 0; i < rest.length; i++) { if (rest[i] === '-n') n = Number(rest[++i]); else if (/^-n\d+$/.test(rest[i])) n = Number(rest[i].slice(2)); else throw new Error('用法：her gate log [-n 20]') }
    if (!(n > 0)) throw new Error('-n 要是正整数')
    const rows = readJsonl(DECISIONS, n)
    print(rows.length ? rows.map(fmtRow).join('\n') : '（还没有记录）')
    return 0
  }
  if (sub === 'run') {
    let since = null, noSend = false
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--no-send') noSend = true
      else if (rest[i] === '--since') since = parseSince(rest[++i])
      else if (rest[i].startsWith('--since=')) since = parseSince(rest[i].slice(8))
      else throw new Error('用法：her gate run [--since 2h] [--no-send]')
    }
    const at = now()
    const opts = { now: at, since: since ? new Date(at.getTime() - since) : null, noSend, deps: { out: print } }
    if (noSend) process.env.HER_NO_SEND = '1' // ask() 兜底时的故障卡片也不发
    const r = noSend ? await runCycle(opts) : await runCycleLocked(opts)
    if (!noSend) for (const x of r.rows || []) print(fmtRow(x))
    print(`gate：${summary(r)}${noSend ? '（--no-send：没发消息、没改水位线和任何状态）' : ''}`)
    return 0
  }
  throw new Error('用法：her gate [status] | run [--since 2h] [--no-send] | log [-n 20] | on | off')
}
