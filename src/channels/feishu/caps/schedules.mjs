// 定时任务（~/.her/schedules.json，见 schedules.mjs）：心跳里检查，到点发一张「⏰ 标题」卡片当话题根、开新会话跑 prompt；
// 会话里 schedule_create 建好任务后在话题发确认卡片，对它回复「撤销」即删除；/cron 列出和管理。
// runSchedules=false（--stdin / --no-send、测试默认）：不到点执行，/cron 照常可用
import { config } from '../../../infrastructure/config.mjs'
import { describeCron } from '../../../infrastructure/scheduler/cron.mjs'
import { SCHEDULE_EVENTS, loadSchedules, findSchedule, updateSchedule, mutateSchedules, dueAction, cronAction, confirmTitle, isUndoReply, nextOf, stamp, upcoming } from '../../../infrastructure/scheduler/schedules.mjs'
import { clip, errorKind, isNetworkError, isoLocal, log, logThrottled, redact } from '../../../infrastructure/util.mjs'
import { readOutboxEvents } from '../../../tools/work/attach.mjs'
import { grey, newThread } from '../../../tasks/thread-state.mjs'

export function schedulesCap(d, { file, run = false, configFile, jobsStateFile }) {
  d.state.scheduleCards ||= {} // 确认卡片 cardId → { scheduleId, title, threadKey, createdAt, status: active|undone }
  const sending = new Set() // 正在发「⏰」卡片的定时任务 id（卡片没发出去时心跳会重试，别叠着发）
  const cards = () => d.state.scheduleCards
  const start = (it, o) => runSchedule(it, o).catch((e) => log(`chat 定时任务 #${it.id} 启动失败：${redact(e.message)}`))

  // schedule_create 写的事件 → 在话题里发确认卡片（内容由守护进程自己读 schedules.json 生成，事件里只信 id）
  function pick(cur) {
    if (!cur.outbox) return Promise.resolve()
    cur.scheduleChain = (cur.scheduleChain || Promise.resolve()).then(async () => {
      for (const ev of readOutboxEvents(cur, SCHEDULE_EVENTS, 'scheduleLines')) {
        const it = typeof ev.id === 'string' || typeof ev.id === 'number' ? findSchedule(loadSchedules(file), String(ev.id)) : null
        if (it) await confirm(cur.job, it)
      }
    }).catch((e) => log(`chat 定时任务确认卡片失败：${redact(e.message)}`))
    return cur.scheduleChain
  }

  async function confirm(job, it) {
    const md = [
      `**要做的事**：${clip(it.prompt, 300)}`,
      grey(`#${it.id} · cron ${it.cron}（Asia/Shanghai）· 合盖/离线错过 ${it.catchUpHours} 小时内醒来补跑一次`),
      grey('对这张卡片回复「撤销」即删除；/cron 查看、暂停、删除全部定时任务。'),
    ].join('\n\n')
    let cardId = null
    try { cardId = (await d.io.replyCard(job.messageId, d.cardOf({ title: confirmTitle(it, d.now()), md, template: 'turquoise' }), { inThread: true }))?.message_id || null } catch (e) { log(`chat 定时任务确认卡片发送失败：${e.message}`) }
    if (!cardId) return null
    cards()[cardId] = { scheduleId: it.id, scheduleCreatedAt: it.createdAt || null, title: it.title, threadKey: job.threadKey || null, createdAt: d.now(), status: 'active', md }
    d.addThreadCard(job.threadKey, cardId) // 对确认卡片的其他回复照常归到这个话题
    for (const [k, e] of Object.entries(cards())) if (d.now() - (e.createdAt || 0) > 30 * 86400000) delete cards()[k]
    d.save()
    log(`chat 定时任务 #${it.id} 确认卡片 ${cardId}`)
    return cardId
  }

  async function undo(cardId, msg) {
    const e = cards()[cardId]
    const r = (title, md) => d.reply(msg.messageId, title, md, 'grey', { inThread: true })
    if (e.status === 'undone') return r('已经撤销过了', `定时任务「${e.title}」已经删了。`)
    let removed = null
    // 只删卡片对应的那一个任务：编号相同但创建时间不同（schedules.json 被重建过、编号重用）的不删
    try {
      removed = mutateSchedules((db) => {
        const i = db.items.findIndex((x) => x.id === String(e.scheduleId) && (!e.scheduleCreatedAt || x.createdAt === e.scheduleCreatedAt))
        return i < 0 ? null : db.items.splice(i, 1)[0]
      }, file)
    } catch (err) { return r('没撤销成', `删除时出错：${clip(redact(err.message), 200)}`) }
    e.status = 'undone'
    d.save()
    try { await d.io.patchCard(cardId, d.cardOf({ title: `⏰ ${e.title} · 已撤销`, md: `${e.md || ''}\n\n${grey(`已按你的「撤销」删除（${stamp(d.now())}）。`)}`, template: 'grey' })) } catch (err) { log(`chat 更新定时任务确认卡片失败：${err.message}`) }
    if (!removed) return r('已经不在了', `定时任务 #${e.scheduleId}「${e.title}」之前就删了（/cron 看现有的）。`)
    log(`chat 定时任务 #${removed.id} 已按「撤销」删除`)
    await d.react(msg.messageId, 'DONE')
    return null
  }

  function record(id, status) {
    try { updateSchedule(id, (x) => { x.lastRunAt = isoLocal(new Date(d.now())); x.lastStatus = status }, file) } catch (e) { log(`chat 记录定时任务 #${id} 结果失败：${e.message}`) }
  }

  // 心跳里调（约每 30 秒）：到点的跑、错过太久的跳过并发一张简短卡片、her cron run 的请求立即跑。先把 lastSlotAt 落盘再执行：同一个时刻只处理一次
  function check() {
    if (!run || d.stopping) return
    const now = d.now()
    let items
    try { items = loadSchedules(file).items } catch (e) { log(`chat 读定时任务失败：${e.message}`); return }
    for (const it of items) {
      if (it.runNow) {
        try { updateSchedule(it.id, (x) => { delete x.runNow }, file) } catch { continue }
        start(it, { manual: true })
        continue
      }
      const a = dueAction(it, now)
      const busy = d.queue.some((j) => j.scheduled?.id === it.id) || [...d.running.values()].some((c) => c.job.scheduled?.id === it.id)
      if (!a) { if (it.retrySlot != null && !busy) retryCard(it, now); continue } // 上次「⏰」卡片没发出去：重试
      try {
        mutateSchedules((db) => {
          const x = findSchedule(db, it.id)
          if (!x) return
          x.lastSlotAt = isoLocal(new Date(a.slot))
          delete x.retrySlot; delete x.retryAttempts // 有更新的时刻到点：之前没发出去的那次不再补
          if (a.kind === 'skip' || busy) x.lastStatus = 'skipped'
        }, file)
      } catch (e) { log(`chat 更新定时任务 #${it.id} 失败（这次不跑）：${e.message}`); continue }
      if (busy) { log(`chat 定时任务 #${it.id} 上一次还没跑完，${stamp(a.slot)} 这次跳过`); continue }
      if (a.kind === 'run') start(it, a)
      else skipNotice(it, a)
    }
  }

  // 「⏰」卡片没发出去（醒来时 Wi-Fi 还没连上、网络抖动）的那一次：每次心跳重试，直到超出补跑窗口（至少 1 小时）；
  // 非网络错误最多试 5 次。超出就放弃（lastStatus 留 card-failed）
  function retryCard(it, now) {
    if (sending.has(it.id)) return
    const slot = it.retrySlot
    const window = Math.max(it.catchUpHours ?? config.schedules?.catchUpHours ?? 6, 1) * 3600000
    if (now - slot > window || (it.retryAttempts || 0) >= 5) {
      try { updateSchedule(it.id, (x) => { delete x.retrySlot; delete x.retryAttempts; x.lastStatus = 'card-failed' }, file) } catch {}
      log(`chat 定时任务 #${it.id} ${stamp(slot)} 那次的卡片一直没发出去，放弃`)
      return
    }
    runSchedule(it, { slot, catchUp: now - slot > 2 * 60000, retry: true }).catch((e) => log(`chat 定时任务 #${it.id} 重试失败：${redact(e.message)}`))
  }

  // 发一张「⏰ 标题」卡片当话题根，排进队列（受 maxConcurrent 限制）。卡片就是会话卡片：运行中 / 结果都更新在它上面，用户 在它的话题里回复 = 接着这个会话。
  // 卡片没发出去：记下 retrySlot，心跳里重试（retryCard）；手动运行（slot 为空）不重试
  async function runSchedule(it, { slot = null, missed = 0, catchUp = false, manual = false, retry = false } = {}) {
    const now = d.now()
    const when = describeCron(it.cron)
    const head = [
      manual ? '（手动运行）' : catchUp && slot ? `（补跑：本该 ${stamp(slot)} 跑，当时合盖或离线）` : '',
      missed ? `期间还错过 ${missed} 次，只补这一次。` : '',
    ].filter(Boolean).join('\n')
    const md = [head, grey(`${when} · 排队中`)].filter(Boolean).join('\n\n')
    let mid = null
    let err = null
    sending.add(it.id)
    try { mid = (await d.io.send(redact(d.brand(`⏰ ${it.title}`)), redact(md), 'blue', `schedule-${it.id}-${slot || now}`, d.icon))?.[0] || null } catch (e) { err = e; logThrottled(`chat-schedule-card:${it.id}:${errorKind(e.message)}`, `chat 定时任务 #${it.id} 卡片发送失败${slot ? '（之后心跳重试）' : ''}：${e.message}`) } finally { sending.delete(it.id) }
    if (!mid) {
      const network = err ? isNetworkError(err) : false
      try {
        updateSchedule(it.id, (x) => {
          x.lastStatus = 'card-failed'
          if (slot == null) return
          if (x.retrySlot !== slot) { x.retrySlot = slot; x.retryAttempts = 0 }
          if (!network) x.retryAttempts = (x.retryAttempts || 0) + 1 // 断网不算一次
        }, file)
      } catch (e) { log(`chat 记录定时任务 #${it.id} 卡片失败出错：${e.message}`) }
      return null
    }
    if (it.retrySlot != null) { try { updateSchedule(it.id, (x) => { if (x.retrySlot === slot) { delete x.retrySlot; delete x.retryAttempts } }, file) } catch {} }
    d.threads[mid] = newThread(mid, { createdAt: now, lastActiveAt: now, title: `⏰ ${it.title}`, cwd: d.cfg.cwd, cards: [mid], schedule: it.id })
    d.queue.push({
      messageId: mid, chatId: null, text: it.prompt, msgType: 'text', createTime: now, receivedAt: now, threadKey: mid, mode: 'new', cardId: mid, lastCardAt: now, noReact: true,
      scheduled: { id: it.id, title: it.title, when, catchUp: !!(catchUp && slot), slot, head },
    })
    d.save()
    log(`chat 定时任务 #${it.id}「${it.title}」开始${manual ? '（手动）' : catchUp ? `（补跑 ${stamp(slot)}）` : ''}${retry ? '（卡片重试成功）' : ''}，话题 ${mid.slice(-8)}`)
    d.pump()
    return mid
  }

  async function skipNotice(it, { slot, missed }) {
    const nx = nextOf(it, d.now())
    const md = `本该 ${stamp(slot)} 跑，当时合盖或离线，醒来已超过补跑窗口 ${it.catchUpHours} 小时，这次跳过${missed > 1 ? `（期间一共错过 ${missed} 次）` : ''}。\n\n${grey(`下次 ${nx ? stamp(nx) : '—'}；要现在补跑发 /cron run ${it.id}`)}`
    log(`chat 定时任务 #${it.id} 错过 ${stamp(slot)}，超过补跑窗口，跳过`)
    try { await d.io.send(redact(d.brand(`⏰ ${it.title} · 已跳过`)), redact(md), 'grey', `schedule-skip-${it.id}-${slot}`, d.icon) } catch (e) { log(`chat 定时任务跳过通知没发出去：${e.message}`) }
  }

  return {
    name: 'schedules', check, run: runSchedule,
    onStart: check,
    onHeartbeat: check,
    // 对定时任务确认卡片回复「撤销」（整句）：守护进程自己删，不交给 claude
    async onMessage(msg, { plain }) {
      if (!plain || !msg.replyTo || !cards()[msg.replyTo] || !isUndoReply(msg.text)) return null
      d.save()
      log(`chat 收到 ${msg.messageId}（「撤销」→ 定时任务确认卡片 ${msg.replyTo}）`)
      await undo(msg.replyTo, msg)
      return 'schedule-undo'
    },
    onCommand({ cmd, rest }, msg, r) {
      if (cmd !== 'cron') return
      let res
      try { res = cronAction(rest, { file, configFile, stateFile: jobsStateFile, now: d.now() }) } catch (e) { res = { text: `没改成：${e.message}` } }
      if (res.runId) {
        const it = findSchedule(loadSchedules(file), res.runId)
        if (it) start(it, { manual: true })
      }
      return r(d.label('定时任务'), res.text)
    },
    file, confirm, // 待确认的 schedule_create 被 用户 确认后（caps/confirm.mjs）照常发确认卡片
    onToolResult: (cur) => { pick(cur) }, // schedule_create 可能刚建了定时任务
    async onRunEnd(cur, res, { ok }) {
      await pick(cur)
      if (cur.job.scheduled) record(cur.job.scheduled.id, ok ? 'ok' : res.stopReason || 'error')
    },
    statusLines() {
      if (!run) return []
      try { const { items } = loadSchedules(file); const up = upcoming(items, d.now()); return [`- 定时任务：${items.length} 个${up ? `，下一个「${up.item.title}」${stamp(up.at)}` : ''}（/cron 查看）`] } catch { return ['- 定时任务：读取失败'] }
    },
  }
}
