// 几个小能力模块：语音（companion_speak → 合成并回复到话题）、附件（outbox 里的文件发到话题）、mcp-bridge（多挂 tb 服务器 + 工具目录）、
// 健康检查（每小时，失败集合变了才推卡片）、部署后待重启（空闲时重启）、brain inbox（「合 1 3」「丢 2」）。
import fs from 'node:fs'
import path from 'node:path'
import { MAX_ATTACH_BYTES } from '../../../tools/feishu/feishu.mjs'
import { healthChange, healthCard } from '../../../infrastructure/health.mjs'
import { SPEAK_EVENTS } from '../../../tools/feishu/voice.mjs'
import { clip, errorKind, log, logThrottled, redact } from '../../../infrastructure/util.mjs'
import { pendingOutbox, markSent, readOutboxFile, readOutboxEvents } from '../../../tools/work/attach.mjs'

const MAX_OUTBOX_FILES = 20
const HEALTH_MS = 60 * 60 * 1000

// ---------------- 语音 ----------------
export function voiceCap(d) {
  // companion_speak 写的请求（只取这次运行的第一条）→ 守护进程合成并回复到话题，在文字结果之后。失败在话题里说一句，不影响文字回复
  async function pickSpeak(cur) {
    if (!cur.outbox || typeof d.io.speak !== 'function') return null
    const ev = readOutboxEvents(cur, SPEAK_EVENTS, 'speakLines').find((e) => typeof e?.text === 'string' && e.text.trim())
    if (!ev) return null
    const { job } = cur
    // 运行期间发了 /companion voice off（或额度用完）：不发
    try { if (!d.companion?.voice?.on()) { log(`chat 语音跳过（话题 ${job.threadKey.slice(-8)}）：语音已关或今天额度不够`); return null } } catch (e) { log(`chat 读语音开关失败（不发语音）：${e.message}`); return null }
    try {
      const v = await d.io.speak(job.messageId, ev.text)
      log(`chat 语音已发（话题 ${job.threadKey.slice(-8)}，${Math.round((v?.durationMs || 0) / 1000)}s，计费 ${v?.billed ?? '?'} 字符）`)
      return v
    } catch (e) {
      log(`chat 语音没发出去：${redact(e.message)}`)
      await d.reply(job.messageId, '语音没发出去', `${clip(redact(e.message), 200)}\n\n文字回复不受影响。`, 'grey', { inThread: true })
      return null
    }
  }
  return {
    name: 'voice',
    // 这次运行能不能说话：开跑时定一次（session 据此给人格提示和 MCP 配置）
    on() {
      if (!d.companion?.voice || typeof d.io.speak !== 'function') return false
      try { return !!d.companion.voice.on() } catch (e) { log(`chat 读语音开关失败（本次不开）：${e.message}`); return false }
    },
    async onReplied(cur, res) { if (cur.speakOn && !res.stopReason && !cur.stopReason) await pickSpeak(cur) }, // /stop、超时、退出时不再合成（花钱）
  }
}

// ---------------- 附件 ----------------
// 运行结束：outbox 里没通过 her attach 发过的文件逐个作为附件发到话题。卡片指向的长回复全文（replyFile）最先发、不占 20 个的名额。
// 内容从 readOutboxFile 安全读出（防符号链接/硬链接/中途替换）后直接交给上传，不再按路径重读；文件名和文本内容在 sendAttachment 里脱敏
export function outboxCap(d) {
  async function send(job, outbox, replyFile = null) {
    const all = pendingOutbox(outbox)
    if (!all.length) return
    const isReply = (f) => replyFile && path.relative(outbox, f) === replyFile
    const files = [...all.filter(isReply), ...all.filter((f) => !isReply(f))]
    const skipped = []
    let n = 0
    for (const f of files) {
      const rel = path.relative(outbox, f)
      if (!isReply(f) && n >= MAX_OUTBOX_FILES) { skipped.push(`${rel}（超过单次 20 个）`); continue }
      if (!isReply(f)) n++
      let buf
      try { buf = readOutboxFile(outbox, f, { maxBytes: MAX_ATTACH_BYTES }) } catch (e) { skipped.push(`${rel}（${clip(e.message, 80)}）`); continue }
      try { await d.io.attach(job.messageId, f, path.basename(f), buf); markSent(outbox, f) } catch (e) { skipped.push(`${rel}（发送失败：${clip(e.message, 80)}）`) }
    }
    if (skipped.length) await d.reply(job.messageId, '有附件没发出', `下面的文件没有发到话题里，原文件在 \`${outbox}\`：\n\n${skipped.map((s) => `- ${s}`).join('\n')}`, 'grey', { inThread: true })
  }
  return { name: 'outbox', send, onReplied: (cur, res, out) => send(cur.job, cur.outbox, out.fileName) }
}

// ---------------- mcp-bridge ----------------
// mcpBridge：async () => { server, catalog }（mcpbridge.chatMcpBridge）；不接或出错都不挂（不能让 chat 失败）
export function toolsCap(d, mcpBridge) {
  if (!mcpBridge) return null
  return {
    name: 'tools',
    async onBeforeRun() {
      let r
      try { r = (await mcpBridge()) || {} } catch (e) { log(`chat mcp-bridge 接入失败（本次不接）：${redact(e.message)}`); r = {} }
      return { mcp: { tb: r.server || null }, tools: r.catalog || '' }
    },
  }
}

// ---------------- 健康检查（health.mjs）----------------
// 每小时一次（邮箱授权失效时 mail 模块立刻叫一次）；失败的集合（不含有自己提醒的 own 项）变了才推一张卡片：新坏的 / 恢复的。
// 已通知的集合存在 state.health.failing，重启不重复报；卡片没发出去就不更新，下次再报
export function healthCap(d, health) {
  if (!health) return null
  const h = {
    name: 'health', running: null, triedAt: 0,
    check(reason) {
      if (d.stopping || h.running) return h.running
      h.triedAt = d.now()
      h.running = Promise.resolve().then(async () => {
        const checks = await health()
        const transient = checks.filter(x => !x.ok && /fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|网络不可用|timed? ?out/i.test(x.detail))
        const previous = d.state.health?.transient || []
        const ch = healthChange(d.state.health?.failing || {}, checks.map(x =>
          transient.includes(x) && !previous.includes(x.key) && !d.state.health?.failing?.[x.key] ? { ...x, ok: true } : x))
        if (ch.changed && !d.io.noSend) {
          const c = healthCard(ch, { maid: !!d.companion })
          await d.io.send(redact(d.brand(c.title)), redact(c.md), c.template, `health-${d.now()}`, d.icon)
          log(`chat 健康检查（${reason}）：${[...ch.degraded.map((x) => `✗ ${x.key}`), ...ch.recovered.map((x) => `✓ ${x.key}`)].join(' ')}`)
        }
        d.state.health = { failing: ch.failing, transient: transient.map(x => x.key), at: d.now() }
        d.save()
      }).catch((e) => { logThrottled(`chat-health:${errorKind(e.message)}`, `chat 健康检查（${reason}）失败，下次再试：${redact(e.message)}`) })
        .finally(() => { h.running = null })
      return h.running
    },
    onHeartbeat(t) { if (t - Math.max(d.state.health?.at ?? 0, h.triedAt) >= HEALTH_MS) h.check('hourly') },
  }
  return h
}

// ---------------- 部署后待重启（deploy.mjs）----------------
// her deploy 等不到空闲时留标记；这里在没有运行中 / 排队的任务、没有进行中的发信 / inbox 合入、没在写交接摘要时重启：
// 派一个脱离进程组的 her deploy --restart-chat（launchctl bootout 会连带杀掉 chat 自己，不能在本进程里做）。心跳里每 30 秒看一次
export function restartCap(d, { flag, restartFn }) {
  if (!flag || !restartFn) return null
  const r = {
    name: 'restart', restarting: false,
    check() {
      if (r.restarting || d.stopping || !fs.existsSync(flag) || d.busy()) return false
      r.restarting = true
      try { restartFn() } catch (e) { r.restarting = false; logThrottled('chat-restart', `chat 待重启：派重启进程失败，稍后再试：${e.message}`); return false }
      try { fs.unlinkSync(flag) } catch {}
      log('chat 空闲，按部署留下的待重启标记重启')
      return true
    },
    onHeartbeat() { r.check() },
  }
  return r
}

// ---------------- brain inbox（inbox.mjs 的 chatInbox()）----------------
// 对 inbox 卡片回复「合 1 3」「丢 2」「全合」「全丢」（整句）：守护进程自己处理，不进私聊会话；合入要调模型，放到入站串行链外
export function inboxCap(d, brainInbox) {
  if (!brainInbox) return null
  const runs = new Set()
  async function handle(cmd, msg) {
    const reaction = cmd.op === 'merge' ? await d.react(msg.messageId, 'OnIt') : null // 合入要一会儿：先表示收到了
    let md
    try { md = await brainInbox.handle(cmd) } catch (e) { md = `没处理成：${clip(redact(e.message), 200)}` }
    if (reaction) d.unreact(msg.messageId, reaction)
    await d.reply(msg.messageId, cmd.op === 'merge' ? 'inbox · 合入' : 'inbox · 丢掉', md, 'grey', { inThread: !!msg.threadId })
  }
  return {
    name: 'inbox', runs,
    inflight: () => [...runs],
    onMessage(msg, { plain }) {
      const ib = plain ? brainInbox.match(msg) : null
      if (!ib) return null
      d.save()
      log(`chat 收到 ${msg.messageId}（inbox：${ib.op === 'merge' ? '合' : '丢'} ${ib.all ? '全部' : ib.nums.join(',')}）`)
      const p = handle(ib, msg).catch((e) => log(`chat 处理 inbox 回复出错：${redact(e.stack || e.message)}`)).finally(() => runs.delete(p))
      runs.add(p)
      return 'inbox'
    },
  }
}
