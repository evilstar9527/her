// 飞书语音：清理口语文本 → 按日预留 → 合成结算 → 转 Opus。实时通话独立计时。
import { bailianKey } from '../../infrastructure/models/gateway.mjs'
import { generate } from '../../infrastructure/models/gateway.mjs'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { config, STATE_DIR } from '../../infrastructure/config.mjs'
import * as secrets from '../../infrastructure/secrets.mjs'
import { acquireLock } from '../../infrastructure/scheduler/state.mjs'
import { run, readJSON, writeFileAtomic, registerSecret, redact, localDate, addDays, clip, oneLine, MASK } from '../../infrastructure/util.mjs'
import { loadCompanionState } from '../../core/settings.mjs'

export const VOICE_LEDGER = path.join(STATE_DIR, 'voice-usage.json')
export const VOICE_TMP = path.join(STATE_DIR, 'tmp')
export const SPEAK_EVENTS = '.companion-speak.jsonl' // 飞书会话里 companion_speak 写到 $HER_CHAT_OUTBOX 的请求（守护进程据此合成并发语音）
const KEEP_DAYS = 14

const vcfg = () => config.companion.voice || {}
// 总开关（配置）+ 运行时开关（/companion voice off）
export const voiceOn = (cfg = vcfg(), st = null) => !!cfg?.enabled && !(st || loadCompanionState()).voiceOff
// 今天剩下的额度还够不够念一条最长的（maxChars 个汉字）：不够就不给私聊会话 companion_speak，免得每次都落成"额度不够"的灰卡片
export const budgetLeft = (cfg = vcfg(), { file = VOICE_LEDGER, now = new Date() } = {}) =>
  cfg?.dailyBillableBudget > 0 && usedToday({ file, now }) + 2 * (cfg.maxChars || 300) <= cfg.dailyBillableBudget

// ---------------- 能念的文字（纯函数） ----------------
const decodeEntities = (s) => s.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&')
const END = /[。！？!?…~～]$/
const SOFT_END = /[，,；;：:、]$/

// markdown / 卡片文字 → 口语：去代码块、行内代码的反引号、链接（留链接文字）、URL、HTML 标签、markdown 符号、表情短码和 emoji、密钥占位；
// 每行补句末标点后连成一段，超过 max 字截到最后一个句末（找不到就截到逗号，再不行硬截加"…"）
export function speakable(text, max = vcfg().maxChars || 300) {
  let s = redact(String(text ?? '')).split(MASK).join('')
  s = s.replace(/```[\s\S]*?(```|$)/g, '\n') // 代码块（含没闭合的）
  s = decodeEntities(s)
  s = s.replace(/<[^>\n]*>/g, '') // HTML / 飞书标签（<font>…）
  s = s.replace(/!\[[^\]]*\]\([^)]*\)/g, '') // 图片
  s = s.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1') // 链接 → 文字
  s = s.replace(/\bhttps?:\/\/\S+|\bwww\.\S+/gi, '')
  s = s.replace(/`+/g, '')
  s = s.replace(/(?<![\d:]):(?:[a-z][a-z0-9_+-]{1,29}|[+-]1):/gi, '') // :smile:（字母开头、前面不是数字：9:30-10:30、8:30:00 这类时间不动）
  s = s.replace(/\p{Extended_Pictographic}|‍|️/gu, '')
  const lines = s.split('\n').map((l) => l
    .replace(/^\s*(?:#{1,6}\s*|>+\s*|[-*+]\s+\[[ xX]\]\s*|[-*+•]\s+|\d+[.)]\s+|\d+、)/, '') // 标题、引用、列表（含任务框、序号）
    .replace(/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/, '') // 表格分隔行
    .replace(/\s*\|\s*/g, '，').replace(/^，|，$/g, '') // 表格单元格
    .replace(/\*\*|__|~~|\*/g, '')
    .replace(/\s+/g, ' ').trim()).filter((l) => l && !/^[-—_=*.。，,\s]+$/.test(l))
  s = lines.map((l, i) => (i < lines.length - 1 && !END.test(l) && !SOFT_END.test(l) ? `${l}。` : l)).join('').trim()
  const chars = [...s]
  if (chars.length <= max) return s
  const cut = chars.slice(0, max).join('')
  const at = (re) => { let i = -1; for (let k = cut.length - 1; k >= 0; k--) if (re.test(cut[k])) { i = k; break } return i }
  const end = at(/[。！？!?…~～；;]/)
  if (end >= max * 0.4) return cut.slice(0, end + 1)
  const soft = at(/[，,、：:]/)
  if (soft >= max * 0.4) return `${cut.slice(0, soft)}…`
  return `${cut}…`
}

const NOT_SENT = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ERR_INVALID_URL'])

// MiniMax 计费估算：1 个汉字（含全角标点）= 2，其他 = 1
export const estimateBilled = (text) => [...String(text ?? '')].reduce((n, c) => n + (/[⺀-鿿豈-﫿　-〿＀-￯]/.test(c) ? 2 : 1), 0)

// ---------------- 每日额度账本 ----------------
const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
function withLedger(fn, file = VOICE_LEDGER, now = new Date()) {
  let release = null
  for (let i = 0; i < 120 && !(release = acquireLock(`${file}.lock`)); i++) sleepMs(25)
  if (!release) throw new Error(`拿不到 ${file}.lock`)
  try {
    const db = readJSON(file, {}) || {}
    db.days ||= {}
    const r = fn(db)
    const oldest = addDays(localDate(now), -KEEP_DAYS)
    for (const d of Object.keys(db.days)) if (d < oldest) delete db.days[d]
    writeFileAtomic(file, JSON.stringify(db, null, 2) + '\n', 0o600)
    return r
  } finally { release() }
}
export const usedToday = ({ file = VOICE_LEDGER, now = new Date() } = {}) => (readJSON(file, {})?.days?.[localDate(now)]?.billed) || 0

// 预留 est（超出预算抛错）；返回 settle(actual | null)：actual = 实际计费（按它结算），null = 退回预留（确定没扣费）
export function reserve(est, { budget = vcfg().dailyBillableBudget, file = VOICE_LEDGER, now = new Date() } = {}) {
  const day = localDate(now)
  withLedger((db) => {
    const e = db.days[day] ||= { billed: 0, count: 0 }
    if (!(budget > 0)) throw Object.assign(new Error('语音额度是 0（config.companion.voice.dailyBillableBudget），不合成'), { budget: true })
    if (e.billed + est > budget) throw Object.assign(new Error(`今天的语音额度不够了（已用 ${e.billed}/${budget} 计费字符，这条约 ${est}）`), { budget: true })
    e.billed += est
  }, file, now)
  return (actual) => withLedger((db) => {
    const e = db.days[day] ||= { billed: 0, count: 0 }
    e.billed = Math.max(0, e.billed - est + (actual == null ? 0 : actual))
    if (actual != null) e.count += 1
  }, file, now)
}

// ---------------- key ----------------
// HER_OFFLINE=1（测试）：钥匙串和环境变量都不读
export async function voiceKey({ env = process.env, cfg=vcfg() } = {}) {
  if (env.HER_OFFLINE === '1') return null
  if (cfg.provider==='bailian') return bailianKey({env})
  const k = (await secrets.getService('her.minimax', 'api-key').catch(() => null)) || env.MINIMAX_API_KEY || null
  if (k) registerSecret(k)
  return k
}

// ---------------- 合成 ----------------
// 返回 { opus: Buffer, durationMs, billed, text }。deps 可注入：fetch、run（ffmpeg）、key、ledger、tmpDir、now
export async function synthesize(input, { cfg = vcfg(), fetch: fetchFn = globalThis.fetch, run: runFn = run, key = null, ledger = VOICE_LEDGER, tmpDir = VOICE_TMP, now = new Date() } = {}) {
  if (!cfg?.enabled) throw new Error('语音在配置里关闭了（config.companion.voice.enabled）')
  const text = speakable(input, cfg.maxChars)
  if (!text) throw new Error('没有能念出来的内容')
  const apiKey = key || (await voiceKey({cfg}))
  if (cfg.provider==='bailian') {
    if (!apiKey) throw Error('没有百炼 key（钥匙串 her.bailian / api-key）')
    const settle=reserve(estimateBilled(text),{budget:cfg.dailyBillableBudget,file:ledger,now})
    const {wav,durationMs,billed}=await generate(text,cfg,apiKey,fetchFn,settle)
    return {opus:await toOpus(wav,{ffmpeg:cfg.ffmpeg,run:runFn,tmpDir,format:'wav'}),durationMs,billed,text}
  }
  if (!apiKey) throw new Error('没有 MiniMax key（钥匙串 her.minimax / api-key，或环境变量 MINIMAX_API_KEY）')
  registerSecret(apiKey) // 错误信息、日志里出现就脱敏（MiniMax 报错可能回显 key）
  const est = estimateBilled(text)
  const settle = reserve(est, { budget: cfg.dailyBillableBudget, file: ledger, now })
  let json
  try {
    const res = await fetchFn(`${cfg.base}/v1/t2a_v2`, {
      method: 'POST', signal: AbortSignal.timeout(60000),
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: cfg.model, text, stream: false,
        voice_setting: { voice_id: cfg.voiceId, speed: cfg.speed ?? 1, vol: 1, pitch: 0 },
        audio_setting: { sample_rate: 32000, bitrate: 128000, format: 'mp3', channel: 1 },
      }),
    })
    const raw = await res.text()
    try { json = JSON.parse(raw) } catch { json = null }
    if (!json) { settle(null); throw new Error(`MiniMax 合成失败：HTTP ${res.status} ${clip(oneLine(raw), 200)}`) }
  } catch (e) {
    // 请求肯定没发出去（DNS、连不上、URL 不对）：退回预留；其他没拿到回应的（超时、连接中途断开）服务端可能已经扣费，预留不退
    if (!e.message.startsWith('MiniMax') && NOT_SENT.has(e.cause?.code ?? e.code)) settle(null)
    throw new Error(redact(e.message.startsWith('MiniMax') ? e.message : `MiniMax 合成失败：${e.message}`))
  }
  const code = json.base_resp?.status_code
  if (code !== 0 || !json.data?.audio) { settle(null); throw new Error(redact(`MiniMax 合成失败：${code ?? '?'} ${clip(oneLine(json.base_resp?.status_msg || ''), 200)}`)) }
  const billed = Number(json.extra_info?.usage_characters) || est
  settle(billed)
  const mp3 = Buffer.from(json.data.audio, 'hex')
  const durationMs = Number(json.extra_info?.audio_length) || Math.round([...text].length * 250)
  return { opus: await toOpus(mp3, { ffmpeg: cfg.ffmpeg, run: runFn, tmpDir }), durationMs, billed, text }
}

// wav / mp3 → opus（16k 单声道 32k，飞书语音消息要 opus）。音频从 stdin 进，opus 写到 ~/.her/tmp 的临时文件再读回（run 的 stdout 是文本，装不了二进制）
export async function toOpus(audio, { format='mp3', ffmpeg = vcfg().ffmpeg || 'ffmpeg', run: runFn = run, tmpDir = VOICE_TMP } = {}) {
  fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 })
  const out = path.join(tmpDir, `voice-${process.pid}-${crypto.randomBytes(4).toString('hex')}.opus`)
  try {
    await runFn(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', format, '-i', 'pipe:0', '-c:a', 'libopus', '-b:a', '32k', '-ar', '16000', '-ac', '1', out], { input: audio, timeout: 60000 })
    const buf = fs.readFileSync(out)
    if (!buf.length) throw new Error('ffmpeg 输出为空')
    return buf
  } catch (e) { throw new Error(redact(`opus 转换失败：${e.message}`)) } finally { try { fs.rmSync(out, { force: true }) } catch {} }
}

// 合成并发出：replyTo 给了就回复那条消息（inThread 发在话题里），否则私信 receiveId（默认 用户）。返回 { message, durationMs, billed, text }
export async function speak(text, { replyTo = null, inThread = false, receiveId, uuidSalt = '', synth = synthesize, send = null } = {}) {
  const v = await synth(text)
  const sendFn = send || (await import('./feishu.mjs')).sendAudio
  const message = await sendFn(v.opus, v.durationMs, { replyTo, inThread, receiveId, uuidSalt })
  return { message, durationMs: v.durationMs, billed: v.billed, text: v.text }
}

// her status / /companion 的一行
export function voiceStatusLine({ cfg = vcfg(), st = null, now = new Date(), file = VOICE_LEDGER, keyOk = null } = {}) {
  if (!cfg) return 'Companion 语音：未配置（config.companion.voice）'
  const s = st || loadCompanionState()
  const state = !cfg?.enabled ? '配置里关闭' : s.voiceOff ? '已关（/companion voice on 打开）' : '开'
  return `Companion 语音：${cfg.provider || 'minimax'} ${cfg.voiceId}（${cfg.model}），${state}${cfg.enabled && !s.voiceOff ? `，主动消息${cfg.proactive ? '配语音' : '不配语音'}` : ''}，今日计费 ${usedToday({ file, now })}/${cfg.dailyBillableBudget} 字符${keyOk == null ? '' : `，key ${keyOk ? '存在' : '缺失（检查语音服务钥匙串）'}`}`
}

// 私聊会话（有 companion_speak 工具时）的说话规则，接在人格提示后面
export const speakGuide = (max = vcfg().maxChars || 300) => [
  '## 你的声音（companion_speak 工具）',
  '- 你可以用 companion_speak({text}) 发一条语音到当前话题（her 合成后发出；文字回复照常发，语音是额外的）。',
  `- 用：用户 想听你说话时（"说给我听""语音回我""跟我说说话"之类）；或者简短、温暖的私人时刻（道晚安、鼓励他）。每次回复最多一条。`,
  `- 念的内容要是自然的口语中文，≤ ${max} 字；不要 markdown、链接、代码、列表符号。`,
  '- 绝不念：工作清单、代码、待办、日报/代码库日报、任何密钥或含敏感信息的内容。这些只用文字。',
  '- 你现在还听不懂 用户 发的语音消息（守护进程会直接让他打字）。',
].join('\n')

// her voice say "<文字>" [--dry|--dry-run]：dry 只合成到 ~/.her/tmp/voice-test.opus（会调用语音服务、花钱），不加则发到 用户 的私聊
export async function voiceCommand(argv, { out = (s) => console.log(s), synth = synthesize, send = null, tmpDir = VOICE_TMP } = {}) {
  const [sub, ...rest] = argv
  const usage = '用法：her voice say "<文字>" [--dry|--dry-run]'
  if (sub !== 'say') throw new Error(usage)
  const DRY = ['--dry', '--dry-run']
  const bad = rest.find((a) => a.startsWith('--') && !DRY.includes(a)) // 拼错的参数不能落成真发送（还把参数念出来）
  if (bad) throw new Error(`不认识的参数 ${bad}。${usage}`)
  const dry = rest.some((a) => DRY.includes(a))
  const text = rest.filter((a) => !DRY.includes(a)).join(' ').trim()
  if (!text) throw new Error(usage)
  if (dry) {
    const v = await synth(text)
    fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 })
    const file = path.join(tmpDir, 'voice-test.opus')
    fs.writeFileSync(file, v.opus, { mode: 0o600 })
    out(`已合成（没有发送）：${file}，${(v.durationMs / 1000).toFixed(1)}s，${v.opus.length} 字节，计费 ${v.billed} 字符；念的是：${v.text}`)
    return 0
  }
  const r = await speak(text, { uuidSalt: `cli-${Date.now()}`, synth, send })
  out(`已发语音到私聊（message_id ${r.message?.message_id || '?'}，${(r.durationMs / 1000).toFixed(1)}s，计费 ${r.billed} 字符）；念的是：${r.text}`)
  return 0
}
