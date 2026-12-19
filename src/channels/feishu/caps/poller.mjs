// 定期拉取的能力模块（Companion 的邮箱、事件提醒 gate）：同一时间只跑一轮；启动、休眠唤醒各一次，之后每 everyMs 一次。
// last = { at, reason, result? , error? }（at 是这一轮开始的时刻）
import { clip, errorKind, localStamp, logThrottled, redact } from '../../../infrastructure/util.mjs'

export function poller(d, { name, fn, everyMs, onError }) {
  const p = {
    name, everyMs, running: null, last: null,
    poll(reason) {
      if (d.stopping || p.running) return p.running
      const at = d.now()
      p.running = Promise.resolve().then(fn)
        .then((result) => { p.last = { at, reason, result } }, (e) => { p.last = { at, reason, error: e.message }; onError(e, reason) })
        .finally(() => { p.running = null })
      return p.running
    },
    inflight: () => p.running ? [p.running] : [],
    onStart() { p.poll('startup') },
    onHeartbeat(t, { wake }) {
      if (wake) p.poll('wake')
      if (t - (p.last?.at ?? 0) >= everyMs) p.poll('periodic')
    },
  }
  return p
}

// Companion 的邮箱（tools/mail/outbound.mjs 的 pollInbox）：mailPoll = { fn, everyMs }
export function mailboxCap(d, mailPoll) {
  if (!mailPoll) return null
  const p = poller(d, { name: 'mailbox', fn: () => mailPoll.fn(), everyMs: mailPoll.everyMs, onError: (e, reason) => logThrottled(`companion-mail:${errorKind(e.message)}`, `Companion 邮件拉取失败（${reason}）：${redact(e.message)}`) })
  p.statusLines = () => {
    const l = p.last
    return [`- Companion 邮箱：上次拉取 ${l ? `${localStamp(l.at)}（${l.reason}${l.error ? `，失败：${clip(l.error, 80)}` : `，取到 ${l.result?.fetched ?? 0} 封、回信 ${l.result?.replied ?? 0}`}）` : '还没有'}`]
  }
  return p
}
