// 信任标记与待确认的写操作（见 tools/work/trust.mjs）：
// - 运行中 / 结束时读 outbox：.untrusted.jsonl（mail_ask、回复草稿打的标记）→ 话题记 untrusted，之后的运行都带 HER_CHAT_UNTRUSTED=1；
//   .pending-writes.jsonl（标记过的会话里 brain_prefer / brain_forget / schedule_create / companion_note 登记的）→ 每次运行一张确认卡片，列出全部待确认项。
// - 用户 对确认卡片回复「好」/「记」/「建」/「确认」（整句）→ 守护进程自己写入（tools/brain/actions.runTool；定时任务照常再发一张可「撤销」的卡片），不交给模型。
//   不回复就不生效；7 天后作废。卡片内容由守护进程按登记的参数生成（先脱敏再转义），用户 看到的就是要写进去的。
import { createSchedule } from '../../../infrastructure/scheduler/schedules.mjs'
import { describeCron } from '../../../infrastructure/scheduler/cron.mjs'
import { prefLine } from '../../../memory/preferences.mjs'
import { runTool } from '../../../tools/brain/actions.mjs'
import { clip, log, oneLine, redact } from '../../../infrastructure/util.mjs'
import { readOutboxEvents } from '../../../tools/work/attach.mjs'
import { UNTRUSTED_EVENTS, PENDING_EVENTS, CONFIRM_TOOLS, isConfirmReply } from '../../../tools/work/trust.mjs'
import { grey, mdEscape } from '../../../tasks/thread-state.mjs'

const EXPIRE_DAYS = 7
const KEEP_DAYS = 30
const KIND_NAME = { diary: '日记', growth: '成长', relationship: '关系' }
const esc = (s, n = 300) => mdEscape(redact(clip(oneLine(s), n)))
const full = (s) => mdEscape(redact(String(s ?? '')))
const cronText = (c) => { try { return describeCron(String(c)) } catch { return String(c) } }

// 一项待确认 → 卡片上的一行（用户 看到的就是要写进去的）
export function describePending({ tool, args = {} }) {
  if (tool === 'follow_up') {
    const action = { add:'登记', snooze:'改期', done:'完成', cancel:'取消' }[args.action]
    return '**跟进 · ' + action + '** ' + [args.id && '#' + args.id, args.title, args.at, args.pr, args.check, args.result, { promise:'Companion 承诺', watch:'关注', mine:'我的承诺' }[args.kind]].filter(Boolean).map(full).join(' · ')
  }
  if (tool === 'brain_prefer') return `**偏好**（${full(args.topic)}）：${full(args.preference)}${args.replaces ? `（覆盖 pref:${esc(args.replaces, 8)}）` : ''}`
  if (tool === 'brain_forget') { const line = prefLine(String(args.id ?? '').trim()); return `**撤销偏好** pref:${esc(args.id, 8)}：${line ? esc(line.replace(/<!--[\s\S]*?-->/, '').replace(/^\s*-\s*/, '')) : '（没找到这条）'}` }
  if (tool === 'schedule_create') return `**定时任务**「${full(args.title)}」· ${esc(cronText(args.schedule ?? args.cron), 60)}\n   要做的事：${full(args.prompt)}`
  if (tool === 'companion_note') return `**Companion 的记忆**（${KIND_NAME[args.kind] || esc(args.kind, 20)}）：${full(args.text)}`
  return esc(tool, 40)
}

export function confirmCap(d) {
  d.state.pendingWrites ||= {} // 确认卡片 cardId → { threadKey, items: [{ tool, args }], createdAt, status: pending|applied|expired, md }
  const cards = () => d.state.pendingWrites

  function pick(cur) {
    if (!cur.outbox) return
    if (readOutboxEvents(cur, UNTRUSTED_EVENTS, 'untrustedLines').length) {
      const t = d.thread(cur.job.threadKey)
      if (t && !t.untrusted) { t.untrusted = true; d.save(); log(`chat 话题 ${t.key.slice(-8)} 读过不可信内容，之后的偏好 / 定时任务 / Companion 记忆要确认`) }
    }
    for (const ev of readOutboxEvents(cur, PENDING_EVENTS, 'pendingLines')) {
      if (CONFIRM_TOOLS.includes(ev?.tool) && ev.args && typeof ev.args === 'object') (cur.pendingWrites ||= []).push({ tool: ev.tool, args: ev.args })
    }
  }

  async function ask(job, items) {
    const md = [items.map((x, i) => `${i + 1}. ${describePending(x)}`).join('\n'), grey('这个话题读过不可信内容（邮件 / 转发的消息 / 推送卡片原文），上面这些会长期生效的改动先不写。对这张卡片**回复「好」**（或「记」「建」）全部生效；不回复就不生效，7 天后作废。')].join('\n\n')
    if (md.length > 3500) {
      if (items.length > 1) {
        for (const item of items) await ask(job, [item])
        return
      }
      return d.reply(job.messageId, '未执行', '内容太长，确认卡无法完整展示。请缩短后重新提交。', 'orange', { inThread: true })
    }
    let cardId = null
    try { cardId = (await d.io.replyCard(job.messageId, d.cardOf({ title: `要你确认 · ${items.length} 项`, md, template: 'orange' }), { inThread: true }))?.message_id || null } catch (e) { log(`chat 待确认卡片发送失败：${e.message}`) }
    if (!cardId) return
    cards()[cardId] = { threadKey: job.threadKey || null, items, createdAt: d.now(), status: 'pending', md }
    d.addThreadCard(job.threadKey, cardId)
    for (const [k, e] of Object.entries(cards())) if (d.now() - (e.createdAt || 0) > KEEP_DAYS * 86400000) delete cards()[k]
    d.save()
    log(`chat 待确认卡片 ${cardId}（${items.map((x) => x.tool).join(', ')}）`)
  }

  async function apply(cardId, msg) {
    const e = cards()[cardId]
    const r = (title, md, template = 'grey') => d.reply(msg.messageId, title, md, template, { inThread: true })
    if (e.status === 'applied') return r('已经生效了', '这张卡片上的改动之前已经写进去了，不会重复写。')
    if (e.status === 'expired' || d.now() - (e.createdAt || 0) > EXPIRE_DAYS * 86400000) { e.status = 'expired'; d.save(); return r('已过期', `这张确认卡片超过 ${EXPIRE_DAYS} 天，作废了；还要的话再跟我说一次。`) }
    e.status = 'applied'; e.appliedAt = d.now(); d.save() // 先落盘：写到一半被杀也不会重复写
    const out = []
    for (const x of e.items) {
      try {
        if (x.tool === 'schedule_create') {
          const sc = d.cap.schedules
          const it = createSchedule(x.args, { file: sc?.file, now: d.now(), createdVia: 'feishu' })
          out.push(`✓ 定时任务 #${it.id}「${esc(it.title, 40)}」`)
          await sc?.confirm({ messageId: msg.messageId, threadKey: e.threadKey }, it) // 照常发一张可「撤销」的确认卡片
        } else out.push(`✓ ${esc(await runTool(x.tool, x.args), 400)}`)
      } catch (err) { out.push(`✗ ${describePending(x).split('\n')[0]}：${esc(err.message, 200)}`) }
    }
    log(`chat 待确认卡片 ${cardId} 已确认：${out.filter((l) => l.startsWith('✓')).length}/${e.items.length} 项生效`)
    const complete = out.every((l) => l.startsWith('✓'))
    const title = complete ? '已生效' : '有改动未生效'
    try { await d.io.patchCard(cardId, d.cardOf({ title: '已确认 · ' + title, md: `${e.md}\n\n${grey(`你回复了「${clip(msg.text.trim(), 6)}」，${title}。`)}`, template: complete ? 'green' : 'orange' })) } catch (err) { log(`chat 更新待确认卡片失败：${err.message}`) }
    return r(title, out.join('\n'), out.every((l) => l.startsWith('✓')) ? 'green' : 'orange')
  }

  return {
    name: 'confirm',
    onToolResult: (cur) => pick(cur),
    async onRunEnd(cur) {
      pick(cur)
      if (cur.pendingWrites?.length) await ask(cur.job, cur.pendingWrites.splice(0))
    },
    async onMessage(msg, { plain }) {
      if (!plain || !msg.replyTo || !cards()[msg.replyTo] || !isConfirmReply(msg.text)) return null
      d.save()
      log(`chat 收到 ${msg.messageId}（确认待写入 ${msg.replyTo}）`)
      await apply(msg.replyTo, msg)
      return 'confirm'
    },
    statusLines: () => { const n = Object.values(cards()).filter((e) => e.status === 'pending' && d.now() - (e.createdAt || 0) <= EXPIRE_DAYS * 86400000).length; return n ? [`- 待确认的改动：${n} 张卡片（读过不可信内容的话题里，对卡片回复「好」生效）`] : [] },
  }
}
