// 主动引擎（life/initiative/index.mjs 的 chatGate()：{ poll, everyMs, feedback, statusLine, set }）：定期跑一轮（事件提醒 + 主动关心）；
// 对提醒卡片（或它的语音）回复一句整句的反馈（"有用""没必要"…）：记下来，回一个表情，不交给 claude
import { clip, errorKind, log, logThrottled, redact } from '../../../infrastructure/util.mjs'
import { poller } from './poller.mjs'

export function gateCap(d, gate) {
  if (!gate) return null
  const p = poller(d, { name: 'gate', fn: () => gate.poll(), everyMs: gate.everyMs, onError: (e, reason) => logThrottled(`gate:${errorKind(e.message)}`, `gate 一轮失败（${reason}）：${redact(e.message)}`) })
  return Object.assign(p, {
    set: (on) => gate.set(on),
    statusLine: () => gate.statusLine(),
    async onMessage(msg, { plain }) {
      if (!plain || !msg.replyTo || !gate.feedback) return null
      let fb = null
      try { fb = gate.feedback(msg.replyTo, msg.text, { messageId: msg.messageId }) } catch (e) { log(`chat 记录事件提醒反馈失败（照常处理）：${e.message}`) }
      if (!fb) return null
      d.save()
      log(`chat 收到 ${msg.messageId}（事件提醒反馈：${fb.label}${fb.dup ? '，重复' : ''}）`)
      await d.react(msg.messageId, fb.emoji)
      return 'gate-feedback'
    },
    statusLines: () => { try { return [`- ${gate.statusLine()}`] } catch (e) { return [`- Companion 事件提醒：状态读取失败（${clip(e.message, 60)}）`] } },
  })
}
