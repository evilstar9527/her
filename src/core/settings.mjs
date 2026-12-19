// ~/.her/companion/state.json：暂停与否、语音开关、处理过的邮件。主动消息的记录和评估时间在 ~/.her/gate/state.json（主动引擎，唯一一份）。
// her chat（暂停语、收邮件）和命令行（her companion pause / voice）都会写：每次"拿锁 → 重新读盘 → 改 → 原子写"。
import path from 'node:path'
import { STATE_DIR, config } from '../infrastructure/config.mjs'
import { acquireLock } from '../infrastructure/scheduler/state.mjs'
import { readJSON, writeFileAtomic, localStamp } from '../infrastructure/util.mjs'

export const COMPANION_DIR = path.join(STATE_DIR, 'companion')
export const COMPANION_STATE = path.join(COMPANION_DIR, 'state.json')
const MAX_MAIL_IDS = 500

export const emptyCompanionState = () => ({
  paused: false, pausedAt: null, prefId: null, // prefId：preferences/communication.md 里"Companion 主动消息"那条（暂停/恢复时 replaces）
  mailProcessed: [], mailFailures: {}, lastMailAt: null, // 邮件按 message-id 去重；lastMailAt：最近一封来信
  voiceOff: false, // /companion voice off：运行时关掉语音（config.companion.voice.enabled 仍是总开关）
  mailPending: {}, // message-id → 已生成、还没确认发出的回信 { subject, text, inReplyTo, at }：重试只重发，不重跑会话
})

export const loadCompanionState = (file = COMPANION_STATE) => ({ ...emptyCompanionState(), ...readJSON(file, {}) })

const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
export function updateCompanionState(fn, file = COMPANION_STATE) {
  let release = null
  for (let i = 0; i < 120 && !(release = acquireLock(`${file}.lock`)); i++) sleepMs(25) // 最多等 3 秒
  if (!release) throw new Error(`拿不到 ${file}.lock`)
  try {
    const st = loadCompanionState(file)
    const r = fn(st)
    st.mailProcessed = (st.mailProcessed || []).slice(-MAX_MAIL_IDS)
    writeFileAtomic(file, JSON.stringify(st, null, 2) + '\n', 0o600)
    return r
  } finally { release() }
}

// ---------------- 暂停语 ----------------
// 只认"整句就是暂停/恢复"的短消息（≤ 24 字；前后可以有标点、称呼、"先/这两天"、"了/吧"之类的语气词）。
// "把日志弄安静点""查完就别来烦我了""可以主动给我发日报"这类派活消息一律交给 claude，不劫持。
const PUNCT_RE = /[\s，,。.!！~～?？…、:：;；"'“”「」]+/g
const HEAD_RE = /^(?:(?:好(?:的|吧)?|行|嗯|那(?:你)?|你|companion)+)?(?:先|今天|今晚|这两天|这几天|最近|暂时|以后|接下来|就)*/i
const TAIL_RE = /(?:了|吧|啊|呀|哈|哦|喔|嘛|呢|啦|哇|一下|一会儿?|一阵子?|一段时间|几天)*$/
const PAUSE_RE = /^(?:(?:别|不要|不用|甭)再?来?(?:烦|打扰|吵)我|安静(?:点|一点|些)?|暂停主动(?:消息|找我)?|(?:别|不要|不用)再?主动(?:找|联系|打扰|烦)我|停止主动(?:消息)?|关(?:掉|闭)主动(?:消息)?)$/
const RESUME_RE = /^(?:又?(?:可以|能)再?来?主动(?:找|联系)我|恢复主动(?:消息)?|又?可以再?来?(?:找|烦)我|继续主动(?:找我|消息)?|打开主动(?:消息)?)$/
export function parseCompanionControl(text) {
  const t = String(text ?? '').trim()
  if (!t || t.length > 24) return null
  const core = t.replace(PUNCT_RE, '').replace(HEAD_RE, '').replace(TAIL_RE, '')
  if (!core) return null
  if (RESUME_RE.test(core)) return 'resume'
  if (PAUSE_RE.test(core)) return 'pause'
  return null
}

// ---------------- 状态展示 ----------------
// care：主动引擎给的 { today, max, next, quietHours }（life/initiative/rules.mjs 的 careStatus）
export function companionStatusLine(st, { cfg, care = null }) {
  const p = cfg.proactive || {}
  if (!cfg.enabled) return 'Companion：未启用'
  return [
    `Companion：主动消息${p.enabled ? '' : '（已在配置里关闭）'}今日 ${care?.today ?? 0}/${p.maxPerDay}`,
    st.paused ? `已暂停（${st.pausedAt ? localStamp(st.pausedAt) : '?'} 起，说"恢复主动"或 /companion resume 恢复）` : '未暂停',
    care?.next ? `下次评估约 ${localStamp(care.next).slice(5)}` : '',
    `安静时段 ${care?.quietHours ?? config.gate.quietHours}`,
    `邮件${cfg.mail?.enabled ? '已启用' : '未启用'}`,
  ].filter(Boolean).join('，')
}
