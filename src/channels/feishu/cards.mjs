// 会话卡片（ChatDaemon 的一部分，混入原型）：每条用户消息一张卡片（reply_in_thread），运行中原地更新（PATCH，节流 + 串行），
// 边生成边显示（流式），完成后更新为结果；结果卡片放不下的全文作为附件（longText，由会话写进 outbox）。
import { config } from '../../infrastructure/config.mjs'
import { buildCard, cardBytes } from '../../tools/feishu/feishu.mjs'
import { log, redact, clip } from '../../infrastructure/util.mjs'
import { progressCard, taskLabel, MODE_LABEL, CARD_TEXT_MAX, headOf, replyFileName, effortFooter, fmtDuration, fmtCost, sentAt } from '../../tasks/thread-state.mjs'

export const cardMethods = {
  cardOf({ title, md, template }) { return buildCard(redact(this.brand(title)), redact(md), template, { icon: this.icon }) },

  // 回复用户消息一张会话卡片（reply_in_thread：创建/延续话题），记下卡片 id、话题 id
  async createCard(job, content) {
    try {
      const m = await this.io.replyCard(job.messageId, this.cardOf(content), { inThread: true })
      job.cardId = m?.message_id || null
      job.lastCardText = `${content.title}\n${content.md}`
      job.lastCardAt = this.now()
      const t = this.thread(job.threadKey)
      if (t && job.cardId) {
        t.cards = [...(t.cards || []), job.cardId].slice(-50)
        // 飞书话题 id / 根消息已经属于别的话题记录时不认领：一个飞书话题只对应一条记录，否则后续回复会串到别的会话
        const others = Object.values(this.threads).filter((x) => x !== t)
        if (m.thread_id && !t.threadId && !others.some((x) => x.threadId === m.thread_id)) t.threadId = m.thread_id
        if (m.root_id && m.root_id !== t.key && !t.aliases.includes(m.root_id) && !this.threads[m.root_id] && !others.some((x) => x.aliases?.includes(m.root_id))) t.aliases.push(m.root_id)
      }
      this.save()
      return job.cardId
    } catch (e) { log(`chat 会话卡片 ${job.messageId} 创建失败：${e.message}`); return null }
  },

  // 原地更新会话卡片；force=false 时受节流（minMs，默认 chat.cardUpdateSec）且内容没变不更新。返回是否更新成功。
  // 同一张卡片的 PATCH 同步串成一条链（job.patching），按调用顺序一个接一个发；force（结果 / 取消）是终态：
  // 置 job.final 后，排在后面的、已经在等的进度更新到自己发送前都会放弃，不会盖掉结果
  updateCard(job, content, { force = false, minMs = null } = {}) {
    if (force) job.final = true
    else if (job.final) return Promise.resolve(false)
    const p = (job.patching || Promise.resolve()).then(async () => {
      const cardId = job.cardP ? await job.cardP : job.cardId // 重启后恢复的排队任务只有 cardId
      if (!cardId) return false
      const text = `${content.title}\n${content.md}`
      if (!force && (job.final || text === job.lastCardText || this.now() - (job.lastCardAt || 0) < (minMs ?? (this.cfg.cardUpdateSec ?? 10) * 1000))) return false
      try { await this.io.patchCard(cardId, this.cardOf(content)); job.lastCardText = text; job.lastCardAt = this.now(); return true } catch (e) { log(`chat 更新卡片 ${cardId} 失败：${e.message}`); return false }
    })
    job.patching = p.catch(() => {})
    return p
  },

  // 运行中卡片：已生成的正文尾部 + 简短状态 + 页脚 effort
  liveCard(cur) { return progressCard(cur.job, { running: true, startedAt: cur.startedAt, info: cur.info, now: this.now(), effort: cur.effort, tailChars: this.cfg.streamTailChars ?? 1200 }) },

  // 定时：运行中的卡片刷新（分钟数，长时间没输出时），排队中的刷新位置（都受 cardUpdateSec 节流）
  tickCards() {
    for (const cur of this.running.values()) if (!cur.finished && !cur.stopReason) this.updateCard(cur.job, this.liveCard(cur))
    for (const j of this.queue) if (j.cardP || j.cardId) this.updateCard(j, progressCard(j, { ahead: this.ahead(j) }))
  },

  // 边生成边显示：claude 每来一个事件都调一次，最多每 chat.streamIntervalMs 更新一次卡片。同一时刻最多一个流式更新在等/在飞
  // （cur.streamTimer 一直占到这次 PATCH 回来），期间来的新内容只记 dirty，回来后再排一次；PATCH 仍走 updateCard 的串行链，
  // 结果（force）置 final 后，还没发出的流式更新都会放弃。
  // 第一段正文不受间隔限制、立刻显示（还在等的状态更新让位给它）；只改状态（思考中 / 在查 brain…）的更新至少隔 chat.statusIntervalMs，
  // 免得 PATCH 名额被"思考中"用掉、短回答从头到尾一个字都没流出来
  streamCard(cur) {
    const iv = this.cfg.streamIntervalMs ?? 1500
    if (!(iv > 0) || cur.finished || cur.stopReason || cur.job.final) return
    const hasText = !!cur.info?.liveText?.trim()
    const firstText = hasText && !cur.textShown
    if (cur.streamTimer) {
      if (firstText && !cur.streamInFlight) { clearTimeout(cur.streamTimer); cur.streamTimer = null } else { cur.streamDirty = true; return }
    }
    cur.streamDirty = false
    const minMs = firstText ? 0 : hasText ? iv : Math.max(iv, this.cfg.statusIntervalMs ?? 4000)
    const wait = firstText ? 0 : Math.max(0, Math.max(cur.job.lastCardAt || 0, cur.streamTriedAt || 0) + minMs - this.now())
    cur.streamTimer = setTimeout(async () => {
      let changed = false
      cur.streamInFlight = true
      try {
        if (cur.finished || cur.stopReason || cur.job.final) return
        cur.streamTriedAt = this.now()
        const withText = !!cur.info?.liveText?.trim()
        const content = this.liveCard(cur)
        const ok = await this.updateCard(cur.job, content, { minMs: withText && !cur.textShown ? 0 : withText ? iv : minMs })
        if (ok && withText && !cur.textShown) { cur.textShown = true; cur.shownAt ??= this.now() }
        changed = !ok && `${content.title}\n${content.md}` !== cur.job.lastCardText // 被节流 / 失败：内容还没上去，再排一次
      } finally {
        cur.streamTimer = null
        cur.streamInFlight = false
        if (cur.streamDirty || changed) this.streamCard(cur)
      }
    }, wait)
  },

  // 结果卡片：标题带耗时、花费和（新会话）/（续）/（话题已关闭后重开）；长结果只放前段，全文作为附件（longText）
  // effort：页脚显示本次的推理强度（和轮数），方便试用期对比
  renderResult(job, res, { mode = 'resume', notes = [], effort = null } = {}) {
    const took = fmtDuration(res.elapsedMs)
    const cost = fmtCost(res.result?.costUsd)
    const label = MODE_LABEL[mode] || ''
    const head = [job.catchUp ? `（补收：${sentAt(job.createTime)} 发的）` : ''].filter(Boolean).join('\n')
    const last = res.lastText ? `\n\n最后的输出：\n${clip(res.lastText, 500)}` : ''
    let title, body, template, longText = null, fileName = null
    if(res.uncertain){
      title='远端状态待核实'
      template='grey'
      body='无法确认远端执行是否结束。请先核对原会话，不要重复提交。'+last
    } else if (res.stopReason === 'timeout') {
      title = `超时终止 · ${took}`; template = 'red'
      body = `单次运行超过 ${fmtDuration(this.cfg.maxRunMin * 60000)}，已终止。${last}`
    } else if (res.stopReason) {
      title = `已终止 · ${took}`; template = 'grey'
      body = (res.stopReason === 'shutdown' ? 'her chat 退出/重启，任务被中断（不会自动重跑，需要的话重发）。' : res.stopReason === 'no-response' ? 'claude 一直没有响应（中转无应答），已终止。' : res.stopReason === 'redirect' ? '已中断，接着处理新的要求。' : '已按要求终止。') + last
    } else if (res.spawnError) {
      title = res.provider === 'codex' ? '启动 Codex 失败' : '启动 claude 失败'; template = 'red'; body = res.spawnError
    } else if (!res.result) {
      title = `claude 异常退出 · ${took}`; template = 'red'
      body = `exit ${res.exitCode ?? '?'}${res.signal ? `（${res.signal}）` : ''}${res.stderr ? `\n\n\`\`\`\n${clip(res.stderr, 1500)}\n\`\`\`` : ''}${last}`
    } else if (res.result.isError) {
      title = `出错 · ${took}${cost ? ` · ${cost}` : ''}`; template = 'red'
      body = clip([res.result.text, ...res.result.errors, res.result.subtype && res.result.subtype !== 'success' ? `（${res.result.subtype}）` : ''].filter(Boolean).join('\n\n') || '（claude 没有给出错误信息）', CARD_TEXT_MAX)
    } else {
      title = `完成 · ${took}${cost ? ` · ${cost}` : ''}`; template = 'green'
      body = res.result.text.trim() || '（没有文字输出）'
      const tail = [head, ...notes].join('\n')
      if (body.length > CARD_TEXT_MAX || cardBytes(buildCard(title, `${tail}\n\n${body}`, template)) > config.feishu.cardMaxBytes) {
        longText = body
        fileName = replyFileName(this.now())
        body = `${headOf(body)}\n\n…（全文 ${body.length} 字，见本话题里的附件「${fileName}」）`
      }
    }
    const turns = res.result?.numTurns
    const footer = effort ? effortFooter(effort, turns ? `${turns} 轮` : '') : ''
    if (job.scheduled) return { title: `⏰ ${job.scheduled.title} · ${title}`, md: [job.scheduled.head, head, ...notes, body, footer].filter(Boolean).join('\n\n'), template, longText, fileName }
    if (job.workId || job.taskId) title = taskLabel(job) + title
    return { title: `${title}${label}`, md: [head, ...notes, body, footer].filter(Boolean).join('\n\n'), template, longText, fileName }
  },

  // 把会话卡片更新为结果；卡片没建成或更新失败时，改为在话题里回复一张（超长分段）
  async finishCard(job, out) {
    const content = { title: out.title, md: out.md, template: out.template }
    if (cardBytes(this.cardOf(content)) <= config.feishu.cardMaxBytes && await this.updateCard(job, content, { force: true })) return true
    if(job.appOwned && !job.cardId)return false
    return !!(await this.reply(job.appOwned?job.cardId:job.messageId, out.title, out.md, out.template, { inThread: true }))
  },
}
