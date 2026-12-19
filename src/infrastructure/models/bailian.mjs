import { modelRequest } from './request.mjs'
// 一级分诊：阿里云百炼 decision-model（System One 协议）。一个事件一次请求，4 个问题放在同一个请求里。
// POST {base}/systemone {model, state, questions} → {answers: {id: {type:'noul', noul} | {type:'choice', choice, probabilities} | {type:'score', score, probabilities}}, usage, latency_ms}
// 评测（/tmp/gate-bench，2026-12-14）：组合分 avg(P(reach_out), 1−P(kind=none)) ≥ 0.5 时 recall 1.00、放行率约 75%、p50 约 205ms。
// reach_out 必须保留原题面（"值得打扰他吗"的措辞会把概率整体压塌）；urgency 只作参考（URGENT / 异常登录之类的词会把它抬高），绝不单凭它打断 用户。
import { config } from '../config.mjs'
import * as secrets from '../secrets.mjs'
import { clip, oneLine, redact, registerSecret, isoLocal } from '../util.mjs'

export const QUESTIONS = {
  reach_out: {
    type: 'noul',
    // 措辞是评测（/tmp/gate-bench、test/fixtures/gate-cases.json）校准过的，故意保留"AI 伙伴"：Companion 后来改成伙伴人设（2026-12-14），
    // 但这句只给分诊模型看、用户 看不到；改措辞会让概率整体漂移（"值得打扰他吗"就把它压塌过），要改先重跑评测再调阈值
    instructions: 'Companion（关心 用户 的 AI 伙伴）应该主动就这件事找 用户（提醒、帮忙、安慰或告知）',
  },
  kind: {
    type: 'choice',
    instructions: '这件事对 用户 属于哪一类',
    criteria: {
      none: '与 用户 无关或无需理会的消息（广告、通知、群聊闲聊）',
      inform: '用户 应该知道但不用马上做什么',
      help: '用户 需要处理或回复，Companion 可以帮忙',
      comfort: '用户 可能受挫、被批评、压力大或情绪低落（包括讽刺、阴阳怪气、委婉批评、被否定、熬夜或连续加班）',
      remind: '有截止时间、约定或容易忘的事',
    },
  },
  urgency: {
    type: 'score',
    instructions: '这件事有多紧急',
    criteria: ['可以忽略', '今天内看看就行', '几小时内处理', '需要马上处理'],
  },
  stress: {
    type: 'noul',
    instructions: '这件事可能让 用户 感到压力、沮丧或难过',
  },
}
export const KINDS = Object.keys(QUESTIONS.kind.criteria)

// 事件 → 分诊模型的 state（字段和评测 cases-ctxprof 一致：用户画像 + from / channel / subject / time / body）。正文脱敏、限长。
// recent：近况（context.recentState 的 compact 版：未完成待办、今天和昨天的会话交接、Companion 最近说过的话，≤ 800 字）——
// 固定画像看不出"这事他正在跟"（2026-12-14 林小安问 CI internal test 被丢，见 test/fixtures/gate-cases.json 的 ci01）
export function buildState(ev, { profile = config.gate.profile, bodyChars = config.gate.bodyChars, recent = '' } = {}) {
  const s = {}
  if (profile) s['用户画像'] = profile
  if (recent) s['近况'] = clip(redact(recent), 1000)
  s.from = clip(oneLine(redact(ev.from || '?')), 120)
  if (ev.channel) s.channel = clip(oneLine(redact(ev.channel)), 80)
  if (ev.subject) s.subject = clip(oneLine(redact(ev.subject)), 200)
  s.time = isoLocal(new Date(ev.time || Date.now()))
  s.body = clip(redact(String(ev.body ?? '')).trim(), bodyChars)
  return s
}

const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : null)
const noul = (a) => num(a?.noul ?? a?.probabilities?.true)

// answers → { reach, kind, kindProbs, urgency, stress, combo }。缺 reach_out 或 kind 概率 → 抛错（当作分诊失败）
export function mapAnswers(answers) {
  const reach = noul(answers?.reach_out)
  const kp = answers?.kind?.probabilities
  if (reach == null || !kp || typeof kp !== 'object') throw new Error(`百炼返回缺少 reach_out / kind：${clip(JSON.stringify(answers ?? null), 200)}`)
  const kindProbs = Object.fromEntries(KINDS.map((k) => [k, num(kp[k]) ?? 0]))
  const kind = answers.kind.choice && KINDS.includes(answers.kind.choice) ? answers.kind.choice : KINDS.reduce((a, b) => (kindProbs[b] > kindProbs[a] ? b : a))
  const u = answers.urgency
  const urgency = typeof u?.score === 'number' ? u.score : u?.probabilities ? Object.entries(u.probabilities).reduce((s, [k, p]) => s + Number(k) * p, 0) : null
  return { reach, kind, kindProbs, urgency, stress: noul(answers.stress), combo: comboScore(reach, kindProbs.none) }
}
export const comboScore = (reach, pNone) => (reach + (1 - (pNone ?? 0))) / 2
const round = (x) => (typeof x === 'number' ? Math.round(x * 1000) / 1000 : x)
export const roundScores = (s) => s && { reach: round(s.reach), kind: s.kind, pNone: round(s.kindProbs?.none), urgency: round(s.urgency), stress: round(s.stress), combo: round(s.combo) }

// key：钥匙串 her.bailian / api-key，兜底环境变量 BAILIAN_API_KEY；HER_OFFLINE=1（测试）一律没有
export async function bailianKey({ cfg = config.gate.bailian, env = process.env } = {}) {
  if (env.HER_OFFLINE === '1') return null
  const k = (await secrets.getService(cfg.keychainService, cfg.keychainAccount).catch(() => null)) || env[cfg.env] || null
  if (k) registerSecret(k)
  return k
}

export class GateError extends Error {
  constructor(msg, { network = false, status = null } = {}) { super(msg); this.network = network; this.status = status }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
// 一次分诊。429 / 5xx / 网络错误按 cfg.tries 重试（指数退避）；仍失败抛 GateError（network=true：网络问题，事件留在队列里下次再试）
export async function judge(state, { cfg = config.gate.bailian, key = null, fetchFn = globalThis.fetch, delayMs = 500 } = {}) {
  const apiKey = key || (await bailianKey({ cfg }))
  if (!apiKey) throw new GateError(`没有百炼 key（钥匙串 ${cfg.keychainService} / ${cfg.keychainAccount}，或环境变量 ${cfg.env}）`)
  const t0 = Date.now()
  for (let i = 0; ; i++) {
    let r, j
    try {
      r = await decisionRequest(state, QUESTIONS, {key:apiKey, cfg, fetchFn, timeoutMs:cfg.timeoutMs || 15000})
      j = await r.json().catch(() => null)
    } catch (e) {
      if (i + 1 < (cfg.tries || 3)) { await sleep(delayMs * 2 ** i); continue }
      throw new GateError(redact(`百炼请求失败：${e?.name === 'TimeoutError' ? '超时' : e.message}`), { network: true })
    }
    if (r.ok && j) {
      const answers = j.answers ?? j.output?.answers
      const scores = mapAnswers(answers)
      return { scores, answers, usage: { input: Number(j.usage?.input_tokens) || 0 }, latencyMs: Date.now() - t0, serverMs: j.latency_ms ?? null }
    }
    const retryable = r.status === 429 || r.status >= 500
    if (retryable && i + 1 < (cfg.tries || 3)) { await sleep(delayMs * 2 ** i); continue }
    throw new GateError(redact(`百炼 HTTP ${r.status}：${clip(oneLine(JSON.stringify(j ?? '')), 200)}`), { status: r.status, network: retryable })
  }
}

function decisionRequest(state, questions, {key, cfg, timeoutMs, fetchFn}) {
  const url = cfg.base.replace(/\/$/, '') + cfg.path
  return modelRequest(url, {model:cfg.model, state, questions},
    {key, signal:AbortSignal.timeout(timeoutMs), fetchFn})
}

export async function decisionAnswers(state, questions, {key, timeoutMs, cfg = config.gate.bailian, fetchFn} = {}) {
  key ||= await bailianKey({cfg})
  if (!key) return null
  const res = await decisionRequest(state, questions, {key, cfg, fetchFn, timeoutMs:timeoutMs ?? cfg.timeoutMs ?? 15000})
  if (!res.ok) return null
  const data = await res.json()
  return data.answers ?? data.output?.answers ?? null
}

export function bailianChat(body, options) {
  return modelRequest(config.gate.bailian.base.replace(/\/$/, '') + '/chat/completions', body, options)
}
