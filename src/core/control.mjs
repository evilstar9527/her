// 暂停 / 恢复 Companion 的主动消息，以及 her chat 用的 Companion 钩子（人格、署名、头像、状态、收邮件）。
// 暂停状态写 ~/.her/companion/state.json（代码据此一条不发），同时用 brain 偏好机制在 preferences/communication.md 记一条（replaces 上一条）。
import { config, BRAIN } from '../infrastructure/config.mjs'
import { prefer } from '../memory/preferences.mjs'
import { clip, oneLine, log, redact } from '../infrastructure/util.mjs'
import { loadCompanionState, updateCompanionState, companionStatusLine } from './settings.mjs'
import { loadGateState } from '../life/initiative/state.mjs'
import { careStatus } from '../life/initiative/rules.mjs'
import { personaPrompt, signTitle } from '../mind/persona.mjs'
import { portraitKey } from '../tools/feishu/portrait.mjs'
import { voiceOn, budgetLeft, speakGuide, voiceStatusLine } from '../tools/feishu/voice.mjs'

// /companion voice on|off：运行时开关（Companion 状态里的 voiceOff），不改 config.json
export function setVoice(on, { stateFile, cfg = config.companion.voice } = {}) {
  const before = loadCompanionState(stateFile)
  updateCompanionState((s) => { s.voiceOff = !on }, stateFile)
  if (!cfg?.enabled) return `语音在配置里是关着的（config.companion.voice.enabled=false），这里${on ? '打开' : '关掉'}也不会出声。`
  if (on) return `好的，我可以开口了。${before.voiceOff ? '' : '（本来就开着）'}私聊里您想听我说话就说"说给我听"；主动消息${cfg.proactive ? '也会配一条语音' : '只发文字'}。`
  return `好的，我先不出声了，只发文字。想听的时候发 \`/companion voice on\`。${before.voiceOff ? '（本来就关着）' : ''}`
}

// action: pause | resume。返回给 用户 的简短确认
export async function setPaused(paused, { said = '', root = BRAIN, stateFile, preferFn = prefer, now = new Date() } = {}) {
  const before = loadCompanionState(stateFile)
  updateCompanionState((s) => { s.paused = paused; s.pausedAt = paused ? now.getTime() : null }, stateFile)
  const quote = said ? `（用户 说"${clip(oneLine(said), 30)}"）` : ''
  const preference = paused
    ? `Companion 主动消息：已暂停${quote}；Companion 不主动找我，直到我说"恢复主动"或发 /companion resume`
    : `Companion 主动消息：已恢复${quote}；Companion 可以按规则主动找我（每天最多 ${config.companion.proactive.maxPerDay} 条，${config.gate.quietHours} 安静）`
  let prefNote = ''
  try {
    const r = await preferFn({ topic: 'communication', preference, reason: '飞书私聊 Companion 暂停/恢复', replaces: before.prefId || null }, { root, now })
    updateCompanionState((s) => { s.prefId = r.id }, stateFile)
    prefNote = `\n📝 已写入 preferences/communication.md（pref:${r.id}）`
  } catch (e) { log(`Companion 暂停/恢复的偏好写入失败（状态已生效）：${redact(e.message)}`) }
  if (paused) return `好的，我先不主动打扰您了。想让我回来，说"恢复主动"或发 \`/companion resume\`。${before.paused ? '（之前就是暂停状态）' : ''}${prefNote}`
  return `是，我回来了。还是老规矩：每天最多 ${config.companion.proactive.maxPerDay} 条，${config.gate.quietHours} 不打扰。${before.paused ? '' : '（本来就没暂停）'}${prefNote}`
}

// her chat 的 Companion 钩子（主动关心的今日条数 / 下次评估来自主动引擎的 gate/state.json）；mailPoll 只在邮件启用时给
export function chatCompanion({ root = BRAIN, cfg = config.companion } = {}) {
  if (!cfg.enabled) return null
  return {
    // voice：这次会话有没有 companion_speak 工具（由守护进程在运行开始时定一次，和 MCP 配置一致）
    persona: ({ voice = false, privateChat = false } = {}) => [personaPrompt({ root, tools: true, privateChat, cfg }), voice ? speakGuide(cfg.voice?.maxChars) : ''].filter(Boolean).join('\n\n'),
    sign: (title) => signTitle(title, { root, cfg }),
    iconKey: () => portraitKey(),
    control: (action, o = {}) => setPaused(action === 'pause', { root, ...o }),
    statusLine: () => { const st = loadCompanionState(); return `${companionStatusLine(st, { cfg, care: careStatus(loadGateState(), { pcfg: cfg.proactive, paused: st.paused }) })}\n${voiceStatusLine({ cfg: cfg.voice, st })}` },
    // 语音：on() 现在能不能说（会话有没有 companion_speak）：开关开着、今天剩下的额度够念一条；set 开关。合成、发送走守护进程的 io.speak
    voice: cfg.voice ? { on: () => voiceOn(cfg.voice) && budgetLeft(cfg.voice), set: (on) => setVoice(on, { cfg: cfg.voice }) } : null,
    brainEnv: { HER_COMPANION_TOOLS: '1' },
  }
}
