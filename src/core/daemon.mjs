import {policy} from '../tasks/projects.mjs'
import {pool} from './nodes/coordinator.mjs'
import {migrate} from '../infrastructure/storage/state.mjs'
// her chat 负责常驻进程的装配、并发、心跳和退出。
// channels/feishu 提供收件与卡片，tasks/threads 和 tasks/run-session 管理工作话题。
// runtime 绑定个人对话、后台执行和持续生活，transport 承载手机连接。
// 能力模块的钩子（都可选）：
//   onStart()                     启动时（await；Companion 头像最多等 5 秒）
//   onHeartbeat(t, { wake })      每 30 秒
//   onMessage(msg, { plain, catchUp }) → 结果字符串 = 已处理（不交给 claude）；null = 不归它管
//   onCommand(cmd, msg, reply)    → 不是 undefined = 已处理（/companion、/cron）
//   onBeforeRun(cur) → { mcp?: { 名字: 服务器 }, tools?: 系统提示里的工具说明 }（并行）
//   onToolResult(cur)             运行中工具结果回来（读 outbox 事件）
//   onRunEnd(cur, res, { ok })    结果卡片之前（await，按顺序）；onReplied(cur, res, out) 结果卡片之后
//   statusLines() → /status 的行；inflight() → 进行中的 Promise（空闲判断、退出前等待）
import { chooseRoute,chooseDevice } from '../tasks/work-route.mjs'
import { classifyFollowup, liveStatus } from '../tasks/followup.mjs'
import fs from 'node:fs'
import path from 'node:path'
import { config, CLAUDE_PROJECTS, CONFIG_FILE } from '../infrastructure/config.mjs'
import { acquireLock, bootTimeMs, processCommand, STATE_FILE as JOBS_STATE_FILE } from '../infrastructure/scheduler/state.mjs'
import { SCHEDULES_FILE } from '../infrastructure/scheduler/schedules.mjs'
import { log, redact, clip, localStamp } from '../infrastructure/util.mjs'
import { STATE_FILE, LOCK_FILE, helpText, loadState, saveState, markProcessed, newThread, findThread, routeMessage, detectWake, parseCommand, fmtDuration, cardText, preview, topicOf, progressCard, EFFORTS } from '../tasks/thread-state.mjs'
import { buildChatContext, handoff } from '../memory/work-context.mjs'
import { findTranscript } from '../infrastructure/terminal/handoff.mjs'
import { runClaude, runCodex, killOrphanGroup, mailServer } from '../tools/work/runner.mjs'
import { FALLBACK_STATE } from '../infrastructure/models/gateway.mjs'
import { RESTART_FLAG, spawnRestartChat } from '../infrastructure/deploy.mjs'
import { feishuIO, stdoutIO } from '../channels/feishu/io.mjs'
import { cardMethods } from '../channels/feishu/cards.mjs'
import { threadMethods, upgradeThreads } from '../tasks/threads.mjs'
import { intakeMethods } from '../channels/feishu/intake.mjs'
import { recoverSession, runSession, effortOf, effortDefaultText } from '../tasks/run-session.mjs'
import { companionCap } from '../channels/feishu/caps/companion.mjs'
import { schedulesCap } from '../channels/feishu/caps/schedules.mjs'
import { mailCap } from '../channels/feishu/caps/mail.mjs'
import { followCap } from '../channels/feishu/caps/follow.mjs'
import { confirmCap } from '../channels/feishu/caps/confirm.mjs'
import { gateCap } from '../channels/feishu/caps/gate.mjs'
import { mailboxCap } from '../channels/feishu/caps/poller.mjs'
import { voiceCap, outboxCap, toolsCap, healthCap, restartCap, inboxCap } from '../channels/feishu/caps/small.mjs'

export { feishuIO, stdoutIO }
const HEARTBEAT_MS = 30 * 1000
const CARD_TICK_MS = 5 * 1000
const SWEEP_MS = 10 * 60 * 1000
export const AUDIO_REPLY = '我现在还听不了语音（飞书语音转文字的权限还没开），打字给我吧。'
const persistJob = ({ cardP, patching, final, ...j }) => j // 排队任务落盘时去掉运行期的 Promise 字段

export class ChatDaemon {
  // contextFn({ mode, thread, recent })：每次运行注入系统提示词的上下文；handoffFn(会话)：交接摘要（测试里注入）
  // projectsRoot：清理会话 jsonl 的根目录；mcpConfig：false 不限制 MCP，其他用 writeMcpConfig 生成
  // fallbackFn：claude 还没说话就失败时这一轮改用 GPT（runner.runCodex）；null = 不兜底。测试环境（HER_OFFLINE=1）默认不兜底，要测就注入；fallbackState：故障提醒去重的状态文件
  // partialHandoffs：{ idleMin, max }：巡检时给闲置 ≥ idleMin 分钟、有新活动的进行中话题写增量交接；null = 不写（测试默认）
  // 能力模块的选项（null = 不接，测试默认）：companion（core/control.mjs 的 chatCompanion()）、mail（tools/mail/index.mjs 的 chatMail()）、mcpBridge、
  //   mailPoll { fn, everyMs }、gate（life/initiative/index.mjs 的 chatGate()）、health、restartFlag / restartFn、brainInbox；
  //   schedulesFile / runSchedules（只有真正在线的守护进程到点执行）/ configFile / jobsStateFile（/cron 列内置任务用）
  constructor({ io, attachRemote, cfg = config.chat, stateFile = STATE_FILE, runFn = runClaude, followupFn = classifyFollowup, claudeBin = null, routeFn = !claudeBin && runFn === runClaude && process.env.HER_OFFLINE !== '1' ? chooseRoute : null, now = () => Date.now(), catchUp = true, larkCmd = null,
    contextFn = null, handoffFn = null, botId = config.feishu.appId, projectsRoot = CLAUDE_PROJECTS, mcpConfig = true, companion = null, personal = null, mailPoll = null, mcpBridge = null, mail = null,
    schedulesFile = SCHEDULES_FILE, runSchedules = false, configFile = CONFIG_FILE, jobsStateFile = JOBS_STATE_FILE,
    fallbackFn = config.llm.fallback?.enabled && process.env.HER_OFFLINE !== '1' ? runCodex : null, fallbackState = FALLBACK_STATE, gate = null, health = null, restartFlag = null, restartFn = null, brainInbox = null, partialHandoffs = null } = {}) {
    Object.assign(this, { io, attachRemote, cfg, stateFile, runFn, followupFn, routeFn, claudeBin, now, botId, projectsRoot, mcpConfig, companion, mail, fallbackFn, fallbackState, partialHandoffs })
    this.dir = path.dirname(stateFile)
    this.outboxRoot = path.join(this.dir, 'outbox')
    this.runsFile = path.join(this.dir, 'runs.jsonl')
    this.catchUpEnabled = catchUp && typeof io.history === 'function'
    this.larkCmd = larkCmd || [config.feishu.larkCli, ['event', 'consume', cfg.eventKey, '--as', 'bot']] // 不加 --quiet：要 ready/exit 标记
    this.state = loadState(stateFile)
    this.corrupt = this.state.corrupt || null // 状态文件读不出来：下次补收时把近 24h 的消息列出来（不执行），见 catchUpOnce
    delete this.state.corrupt
    if (this.corrupt) log(`⚠️ chat 状态文件损坏，已挪到 ${this.corrupt}；已处理记录丢失，补收时只列出近期消息、不执行`)
    delete this.state.mailAuthNoticeAt // 旧版 Gmail 授权失效提醒的去重记录：已并进健康检查
    upgradeThreads(this.state.threads, now())
    this.queue = this.state.queue
    for (const j of this.queue) if (!j.threadKey) Object.assign(j, this.routeJob(j, null)) // 升级前排队的消息：按新规则补上话题
    this.interrupted = this.state.running || [] // 上次被硬杀时正在跑的，start() 里清理并告知
    this.running = new Map() // threadKey → { job, startedAt, info, handle, stopReason, finished, replied, done }
    this.routing = new Set()
    this.reacting = new Map() // messageId → OnIt 表情请求（resolve 成 reaction_id）
    this.paused = false // start() 清理残留 claude 期间不起新任务
    this.chain = Promise.resolve() // 入站处理串行化，保证顺序
    this.stream = { kind: 'none', status: '未启动', since: null, restarts: 0, ready: 0 }
    this.lastCatchUp = null // { at, reason, picked, tooOld, error }
    this.timers = []
    this.stopping = false
    this.idleWaiters = []
    this.icon = null // Companion 头像 image_key（companion 模块启动时取、定期刷新）
    this.contextFn = contextFn || ((o) => buildChatContext({ now: new Date(this.now()), transcriptOf: (sid, t) => findTranscript(sid, t.cwd || this.cfg.cwd, this.projectsRoot), ...o }))
    this.handoffFn = handoffFn || personal?.handoff || ((s) => handoff(s,{askFn:personal?.summarize}))
    this.handoffs = new Map() // threadKey → 进行中的交接摘要 Promise
    this.partialKeys = new Set() // 其中是增量交接（话题还开着）的
    // 顺序有意义：onMessage / statusLines / onBeforeRun 的合并 / onReplied（附件在语音前）/ 心跳（待重启在定时任务前）都按这个顺序
    this.caps = [
      companionCap(this), restartCap(this, { flag: restartFlag, restartFn }), schedulesCap(this, { file: schedulesFile, run: runSchedules, configFile, jobsStateFile }),
      mailCap(this), confirmCap(this), followCap(this), toolsCap(this, mcpBridge), gateCap(this, gate), mailboxCap(this, mailPoll), healthCap(this, health), inboxCap(this, brainInbox), outboxCap(this), voiceCap(this), personal, personal?.bindWork?.(this), personal?.realtime, personal?.execution, personal?.life,
    ].filter(Boolean)
    this.cap = Object.fromEntries(this.caps.map((c) => [c.name, c]))
  }

  // ---- 能力模块 ----
  emit(hook, ...args) { for (const c of this.caps) { try { c[hook]?.(...args) } catch (e) { log(`chat ${c.name}.${hook} 出错：${redact(e.message)}`) } } }
  async emitSeq(hook, ...args) { for (const c of this.caps) if (c[hook]) await c[hook](...args) }
  inflight() { return this.caps.flatMap((c) => c.inflight?.() || []) }
  // 有活在干：运行中 / 排队的任务、在写交接摘要、能力模块的进行中操作（发信、inbox 合入）
  busy() { return !!(this.running.size || this.queue.length || this.handoffs.size || this.inflight().length) }

  get threads() { return this.state.threads }
  thread(key) { return this.state.threads[key] }
  addThreadCard(key, cardId) { const t = key && this.thread(key); if (t) t.cards = [...(t.cards || []), cardId].slice(-50) }

  save() {
    this.state.supportsIdleRestart = !!this.cap?.restart
    this.state.queue = this.queue.map(persistJob)
    // 最终结果发出去就不算"运行中"了：之后（删表情时）被杀，重启不会再报一次"被中断"
    this.state.running = [...this.running.values()].filter((c) => !c.replied).map((c) => ({ messageId: c.job.messageId, threadKey: c.job.threadKey, startedAt: c.startedAt, pgid: c.handle?.pid ?? null,
      ...(c.execution&&!c.finished?{execution:c.execution,job:persistJob(c.job),effort:c.effort,followups:c.followups}:{}), reactionId: c.job.reactionId ?? null, cardId: c.job.cardId ?? null }))
    try { saveState(this.state, this.stateFile) } catch (e) { log(`chat 保存状态失败：${e.message}`); return false }
  }

  serial(fn) {
    const p = this.chain.then(fn).catch((e) => log(`chat 处理失败：${redact(e.stack || e.message)}`))
    this.chain = p
    return p
  }

  // ---- 出站（都脱敏；失败只记日志，不影响主流程） ----
  brand(title) { try { return this.companion ? this.companion.sign(title) : title } catch { return title } } // 有 Companion 时署名 "Companion · …"
  label(title) { return this.companion ? title : `demo · ${title}` } // 命令回复的标题（无 Companion 时保持 "demo · …"）
  async reply(messageId, title, md, template = 'blue', { inThread = false } = {}) {
    title = redact(this.brand(title)); md = redact(md)
    try { return await this.io.reply(messageId, title, md, template, { inThread, icon: this.icon }) } catch (e) {
      log(`chat 回复 ${messageId} 失败：${e.message}；改为直接私信`)
      try { return await this.io.send(title, md, template, messageId, this.icon) } catch (e2) { log(`chat 私信也失败：${e2.message}`) } // messageId 进 uuid：同内容的兜底卡片不被去重吞掉
    }
  }
  async react(messageId, emoji) {
    try { return await this.io.react(messageId, emoji) } catch (e) { log(`chat 表情 ${emoji} → ${messageId} 失败：${e.message}`); return null }
  }
  async unreact(messageId, reactionId) {
    if (!reactionId) return
    try { await this.io.unreact(messageId, reactionId) } catch (e) { log(`chat 删除表情失败：${e.message}`) }
  }
  async dropReaction(job) {
    const rid = await (this.reacting.get(job.messageId) ?? job.reactionId)
    this.reacting.delete(job.messageId)
    await this.unreact(job.messageId, rid)
  }

  // 用户回复的是机器人发的消息（推送卡片、之前的回复）：拉父消息内容；不是机器人发的、拉不到都返回 null
  async fetchParent(id) {
    if (!id || typeof this.io.fetchMessage !== 'function') return null
    try {
      const m = await this.io.fetchMessage(id)
      if (!m || m.sender?.sender_type !== 'app' || (this.botId && m.sender?.id && m.sender.id !== this.botId)) return null
      if (m.msg_type === 'audio' || /^<audio\b/.test(String(m.content || ''))) return { audio: true, text: '' } // 语音本身没有文字（主动消息的语音回复在卡片上，调用方改取话题根）
      const text = redact(clip(cardText(m.content), 3000))
      return text ? { text } : null
    } catch (e) {
      log(`chat 拉父消息 ${id} 失败：${e.message}`)
      return null
    }
  }

  context(o) {
    try { return this.contextFn(o) || '' } catch (e) { log(`chat 组装上下文失败：${e.message}`); return '' }
  }

  // ---- 入站 ----
  routeJob(msg, cmd) {
    const r = routeMessage(this.threads, msg, cmd)
    if (!this.thread(r.key)) this.threads[r.key] = newThread(r.key, { createdAt: this.now(), lastActiveAt: this.now(), title: topicOf(msg.text), cwd: this.cfg.cwd })
    return { threadKey: r.key, mode: r.mode, reply: !!r.reply, ...(r.fresh ? { fresh: true } : {}) }
  }

  logReceived(msg, catchUp, job = null) {
    log(`chat 收到 ${msg.messageId}（${msg.msgType}，${msg.text.length} 字${catchUp ? '，补收' : ''}${job ? `，话题 ${job.threadKey.slice(-8)} ${job.mode}` : ''}）`)
  }

  // 已处理标记、话题登记和入队在同一次落盘里完成（之前不 await 任何网络请求），中途被杀也不会"标了已处理却没排上"
  async accept(msg, { catchUp }) {
    if (!markProcessed(this.state, msg.messageId)) { log(`chat 重复 ${msg.messageId}，跳过`); return 'dup' }
    this.state.lastCreateTime = Math.max(this.state.lastCreateTime || 0, msg.createTime)
    if (msg.chatId) this.state.chatId = msg.chatId
    const plain = msg.msgType === 'text' || msg.msgType === 'post'
    // 语音消息：现在听不了（飞书语音转文字要 speech_to_text:speech 权限，机器人应用没开），固定回复让他打字，不交给 claude
    if (msg.msgType === 'audio') {
      this.save()
      log(`chat 收到 ${msg.messageId}（audio${catchUp ? '，补收' : ''}，固定回复）`)
      await this.reply(msg.messageId, '还听不了语音', AUDIO_REPLY, 'grey', { inThread: !!msg.threadId })
      return 'audio'
    }
    // 能力模块先看：撤销定时任务、事件提醒反馈、inbox 合入 / 丢弃、草稿「发」、顶层的暂停语
    for (const c of this.caps) {
      const handled = c.onMessage && await c.onMessage(msg, { plain, catchUp })
      if (handled) return handled
    }
    const cmd = plain ? parseCommand(msg.text) : null
    let job = null
    if (!cmd || ((cmd.cmd === 'c' || cmd.cmd === 'new') && cmd.rest)) {
      const text = cmd ? cmd.rest : msg.text
      job = { ...msg, text, catchUp, receivedAt: this.now(), ...this.routeJob({ ...msg, text }, cmd) }
      this.queue.push(job)
    }
    this.save()
    this.logReceived(msg, catchUp, job)
    if (job) {
      const cur = this.running.get(job.threadKey)
      if (plain && !cmd && !catchUp && cur && !cur.finished && !cur.stopReason && !cur.job.scheduled && !this.queue.some(j => j !== job && j.threadKey === job.threadKey)) {
        // 分诊期间保留落盘记录，防止旧任务恰好退出时 pump 抢先执行这条消息。
        this.routing.add(job)
        try {
          const action = await this.followup(cur, job)
          if (action) return action
        } finally { this.routing.delete(job) }
      }
      return this.started(job)
    }
    await this.command(cmd, msg)
    return 'command'
  }

  async followup(cur, job) {
    let intent
    try { intent = await this.followupFn(job.text) } catch { /* 网络失败时原文交给主会话 */ }
    const i = this.queue.indexOf(job)
    if (i < 0) return 'cancelled'
    if (this.running.get(job.threadKey) !== cur || cur.finished || cur.stopReason || this.stopping) return null
    if(intent==='clarify'){
      this.queue.splice(i,1)
      this.save()
      await this.reply(job.messageId,'确认任务操作','当前任务仍在运行。你是要停止本轮，还是只补充要求？','blue',{inThread:true})
      return 'answered'
    }
    const status = intent === 'runtime' || intent === 'progress'
    const stop = intent === 'stop'
    if (!status && !stop && !this.steer(cur, job.text, intent === 'redirect')) {
      if (intent === 'redirect' && cur.handle && !cur.info?.result) {
        cur.stopReason = 'redirect'
        cur.handle.stop('redirect')
      }
      return null
    }
    this.queue.splice(i, 1)
    this.emit('onTaskMention',cur.job)
    if (stop) {
      cur.stopReason = 'stopped'
      cur.handle?.stop('stopped')
    }
    this.save()
    if (status) await this.reply(job.messageId, '当前会话', liveStatus(cur, this.now()), 'blue', { inThread: true })
    else if (stop) await this.reply(job.messageId, '正在停止', '已请求停止这个话题的任务。', 'grey', { inThread: true })
    else await this.react(job.messageId, 'OK')
    return status ? 'answered' : stop ? 'stopped' : 'steered'
  }

  // 工作话题、个人飞书和实时通话共用一个写入点。只操作绑定的这次运行。
  steer(cur, text, redirect) {
    if (!cur || this.running.get(cur.job.threadKey) !== cur || cur.finished || cur.stopReason || this.stopping) return false
    // A bounded group summary cannot accept arbitrary shell/agent followups.
    if (cur.job.group) return false
    if (!cur.handle && !cur.engine && !this.claudeBin && this.runFn === runClaude) {
      (cur.early ||= []).push(text)
    } else if (!cur.handle && cur.route === 'codex' && redirect) {
      (cur.pendingInput ||= []).push({ text, interrupt: redirect })
    } else if (!cur.handle?.steer?.(text, redirect)) return false
    cur.followups ||= []
    if (redirect) cur.steps=null
    cur.followups.push(text)
    return true
  }

  // 排在它前面、会挡住它的任务数：同话题运行中的 + 队列里排在前面的
  ahead(job) {
    const i = this.queue.indexOf(job)
    return (this.running.has(job.threadKey) ? 1 : 0) + (i < 0 ? 0 : i) + (this.running.size >= (this.cfg.maxConcurrent || 3) && !this.running.has(job.threadKey) ? 1 : 0)
  }

  // 已入队之后：加 OnIt、推动队列、回复会话卡片（排队中 / 运行中）
  async started(job) {
    this.cap.personalWork?.track(job)
    const p = this.react(job.messageId, 'OnIt').then((id) => { if (id) { job.reactionId = id; this.save() } return id })
    this.reacting.set(job.messageId, p)
    this.pump()
    const cur = this.running.get(job.threadKey)
    const runningNow = cur?.job === job
    job.cardP = this.createCard(job, runningNow ? this.liveCard(cur) : progressCard(job, { ahead: this.ahead(job) }))
    await Promise.all([p, job.cardP])
    return runningNow ? 'started' : 'queued'
  }

  // ---- 命令：立即响应，不排队 ----
  async command(c, msg) {
    const { cmd, rest } = c
    log(`chat 命令 /${cmd}`)
    const inThread = !!msg.threadId // 话题里发的命令回复在话题里；顶层的直接回复，不开新话题
    const known = findThread(this.threads, msg)
    const r = (title, md) => this.reply(msg.messageId, title, md, 'grey', { inThread })
    if (cmd === 'help') return r(this.label('用法'), helpText(this.cfg))
    if (cmd === 'status') return r(this.label('状态'), this.statusText())
    if (cmd === 'c') return r(this.label('/c'), '用法：`/c 内容` = 接着最近活跃的话题继续。')
    for (const cap of this.caps) { const p = cap.onCommand?.(c, msg, r); if (p !== undefined) return p }
    if (cmd === 'effort') {
      const a = rest.toLowerCase()
      const def = effortDefaultText(this.cfg, this.now())
      if (!known) return r(this.label('/effort'), `默认推理强度：${def}（config.chat.effort）。在话题里发 \`/effort low|medium|high\` 改那个话题之后的运行，\`/effort default\` 恢复默认。`)
      if (!a) return r('推理强度', `本话题：${effortOf(known, this.cfg, this.now()) || 'claude 默认'}${known.effort ? '（本话题设置）' : '（默认）'}。可选 \`/effort low|medium|high|default\`。`)
      if (a === 'default' || a === 'reset') { delete known.effort; this.save(); return r('推理强度', `本话题恢复默认：${def}。`) }
      if (!EFFORTS.includes(a)) return r('推理强度', `不认识「${clip(rest, 20)}」，可选 low / medium / high / default。`)
      known.effort = a
      this.save()
      return r('推理强度', `本话题之后的运行用 effort ${a}${this.running.has(known.key) ? '（正在跑的这次不变）' : ''}。`)
    }
    if (cmd === 'new') {
      if (known?.status === 'open' && !this.running.has(known.key)) { this.closeThread(known.key, 'new'); return r('已关闭本话题', '交接摘要写入 brain/journal；之后在本话题回复会带摘要开新会话。') }
      return r(this.label('/new'), '直接发顶层消息就是新话题；`/new 内容` 等同于此。')
    }
    if (cmd === 'stop') return this.stop(known ? [known.key] : inThread || msg.rootId ? [] : null, inThread, r) // 话题里发：只停这个话题；顶层发（null）：停全部
  }

  async stop(scope, inThread, r) {
    const hit = (key) => scope == null || scope.includes(key)
    const dropped = this.queue.filter((j) => hit(j.threadKey))
    this.queue = this.queue.filter((j) => !hit(j.threadKey))
    for (const j of dropped) { // 取消掉的排队任务所在话题从没跑起来过（没有会话）：删掉这条空记录，免得挂在 /status 里、被 /c 选中
      const th = this.thread(j.threadKey)
      if (th?.status === 'open' && !th.deferredHandoffs?.length && !th.sessionId && !th.turns && !this.running.has(th.key) && !this.queue.some((q) => q.threadKey === th.key)) delete this.threads[th.key]
    }
    this.save()
    const stopped = []
    for (const [key, cur] of this.running) if (hit(key) && !cur.stopReason && !cur.finished) { cur.stopReason = 'stopped'; cur.handle?.stop('stopped'); stopped.push(cur) }
    await r(stopped.length?'已请求停止':'已处理', [
      stopped.length ? stopped.map((c) => `已请求停止「${this.thread(c.job.threadKey)?.title || preview(c.job.text, 30)}」（运行了 ${fmtDuration(this.now() - c.startedAt)}）。`).join('\n') : (inThread ? '本话题没有运行中的任务。' : '当前没有运行中的任务。'),
      `清空排队 ${dropped.length} 条${dropped.length ? '（没有执行，需要的话重发）：' : '。'}`,
      ...dropped.map((j) => `- ${preview(j.text, 40)}`),
    ].join('\n'))
    for (const j of dropped) { // 先回复再改卡片、去表情：这些接口慢不拖住 /stop 的回应
      this.updateCard(j, { title: '已取消', md: '已按 /stop 取消，没有执行。', template: 'grey' }, { force: true })
      await this.dropReaction(j)
    }
  }

  statusText() {
    const t = this.now()
    const s = this.stream
    const c = this.lastCatchUp
    const open = Object.values(this.threads).filter((x) => x.status === 'open').sort((a, b) => (b.lastActiveAt || 0) - (a.lastActiveAt || 0))
    const line = (x) => {
      const cur = this.running.get(x.key)
      const queued = this.queue.filter((j) => j.threadKey === x.key).length
      const st = cur ? `${cur.stopReason ? '正在终止' : '运行中'} ${fmtDuration(t - cur.startedAt)}${cur.info?.lastTool ? `，最近工具 ${cur.info.lastTool}` : ''}` : '空闲'
      const where = x.route === 'ubuntu' ? ' · Ubuntu' : x.route === 'codex' ? ' · Mac' : ''
      return `- 「${x.title || '?'}」${st}${where}${queued ? `，排队 ${queued}` : ''}，最后活跃 ${localStamp(x.lastActiveAt)}${x.lastInputTokens ? `，上下文约 ${Math.round(x.lastInputTokens / 1000)}k` : ''}`
    }
    return [
      `**进行中的话题（${open.length}）**`,
      ...(open.length ? open.map(line) : ['- 无']),
      '',
      `- 并发：${this.running.size}/${this.cfg.maxConcurrent || 3}，排队 ${this.queue.length}`,
      `- 已关闭待交接：${Object.values(this.threads).filter((x) => x.status === 'closed' && !x.handoffDone).length}；闲置 ${this.cfg.closeIdleHours ?? 4} 小时或上下文超 ${Math.round((this.cfg.closeContextTokens ?? 100000) / 1000)}k 自动关闭`,
      `- 事件流：${s.kind === 'stdin' ? 'stdin（测试模式）' : `${s.status}${s.since ? `（${localStamp(s.since)} 起）` : ''}${s.restarts ? `，已重启 ${s.restarts} 次` : ''}`}`,
      `- 上次补收：${c ? `${localStamp(c.at)}（${c.reason}${c.error ? `，失败：${clip(c.error, 80)}` : `，执行 ${c.picked} 条${c.tooOld ? `、太旧 ${c.tooOld} 条` : ''}`}）` : this.catchUpEnabled ? '还没有' : '已关闭（--stdin / --no-send）'}`,
      `- 工作目录：\`${this.cfg.cwd}\`；推理强度默认 ${effortDefaultText(this.cfg, t)}（话题里 \`/effort\` 可改）`,
      ...this.caps.flatMap((cap) => cap.statusLines?.() || []),
    ].join('\n')
  }

  // ---- 执行：运行中可追问、补充或打断，全局不超过 maxConcurrent ----
  pump() {
    if (this.stopping || this.paused) return
    const max = this.cfg.maxConcurrent || 3
    const schedMax = max > 1 ? max - 1 : max // 定时任务最多占 max-1 个名额：醒来一批补跑时，用户 新发的消息不用排在它们后面
    for (let i = 0; i < this.queue.length && this.running.size < max;) {
      const job = this.queue[i]
      if (this.routing.has(job) || this.running.has(job.threadKey)) { i++; continue }
      if (job.scheduled && [...this.running.values()].filter((c) => c.job.scheduled).length >= schedMax) { i++; continue }
      this.cap.personalWork?.track(job)
      this.queue.splice(i, 1)
      const cur = { job, startedAt: this.now(), info: null, handle: null, stopReason: null, finished: false, replied: false, effort: effortOf(this.thread(job.threadKey), this.cfg, this.now()) }
      this.running.set(job.threadKey, cur)
      cur.done = runSession(this, cur)
        .catch((e) => log(`chat 执行 ${job.messageId} 出错：${redact(e.stack || e.message)}`))
        .finally(() => { this.running.delete(job.threadKey); this.save(); this.pump() })
    }
    this.save()
    if (!this.running.size && !this.queue.length) this.notifyIdle()
  }

  notifyIdle() { for (const w of this.idleWaiters.splice(0)) w() }
  // 队列跑空、能力模块进行中的操作（「发」、inbox 合入）也处理完
  async idle() {
    if (this.running.size || this.queue.length) await new Promise((r) => this.idleWaiters.push(r))
    for (let ps; (ps = this.inflight()).length;) await Promise.allSettled(ps)
  }

  // ---- 生命周期 ----
  async start() {
    fs.mkdirSync(this.dir, { recursive: true })
    // Reserve running topics before capability reconciliation. Never enqueue
    // an interrupted payload: only the original socket can be attached.
    const remote=[]
    const interrupted=this.interrupted.filter(r=>{
      if(!this.attachRemote||!r.execution||!r.job||!!r.job.group!==!!r.execution.summary||
        r.job.threadKey!==r.threadKey||r.job.messageId!==r.messageId||
        !this.thread(r.threadKey)||this.running.has(r.threadKey))return true
      const cur={job:r.job,startedAt:r.startedAt,execution:r.execution,effort:r.effort,followups:r.followups}
      this.running.set(r.threadKey,cur)
      remote.push(cur)
      return false
    })
    this.interrupted = []
    const orphans = []
    if (interrupted.length) { // 上次被硬杀时正在跑的任务：残留的 claude 进程组先终止（否则会和下一条消息同时 --resume 同一会话），再告知，不自动重跑
      this.paused = true
      for (const r of interrupted) {
        let o = 'none'
        try { o = await killOrphanGroup(r.pgid, { startedAt: r.startedAt, bootMs: bootTimeMs(), commandOf: processCommand }) } catch (e) { log(`chat 清理残留 claude 失败：${e.message}`) }
        orphans.push(o)
        log(`chat 上次运行被中断：${r.messageId}${o === 'killed' ? `，已终止残留的 claude 进程组 ${r.pgid}` : ''}`)
      }
      this.paused = false
      this.save()
    }
    await Promise.all(this.caps.map((c) => c.onStart?.())) // Companion 头像（最多 5 秒）、到点的定时任务、邮箱 / 主动引擎第一轮
    for(const cur of remote){
      const key=cur.job.threadKey
      cur.done=recoverSession(this,cur)
        .catch(()=>log('SSH 恢复结果待核实，未重发'))
        .finally(()=>{this.running.delete(key);this.save();this.pump()})
    }
    this.sweep() // 补做没写完的交接（含升级前的旧会话）、闲置关闭、清理
    this.pump() // 恢复的排队
    for (const [i, r] of interrupted.entries()) {
      const md = `her chat 重启了，这条消息的任务（${localStamp(r.startedAt)} 开始）没跑完${orphans[i] === 'killed' ? '（还在跑的 claude 已终止）' : ''}，不会自动重跑；需要的话重发。`
      let done = false
      if (r.cardId) { try { await this.io.patchCard(r.cardId, this.cardOf({ title: '上次运行被中断', md, template: 'grey' })); done = true } catch {} }
      if (!done) await this.reply(r.messageId, '上次运行被中断', md, 'grey', { inThread: true })
      await this.unreact(r.messageId, r.reactionId)
    }
    let lastBeat = this.now()
    let lastPeriodic = lastBeat
    let lastSweep = lastBeat
    this.timers.push(setInterval(() => {
      const t = this.now()
      const wake = detectWake(lastBeat, t)
      if (wake) { log(`chat 检测到休眠唤醒（心跳间隔 ${fmtDuration(t - lastBeat)}）`); this.catchUp('wake'); lastPeriodic = t }
      else if (this.cfg.catchUpEveryMin > 0 && t - lastPeriodic >= this.cfg.catchUpEveryMin * 60000) { lastPeriodic = t; this.catchUp('periodic') }
      if (t - lastSweep >= SWEEP_MS) { lastSweep = t; this.sweep() }
      this.emit('onHeartbeat', t, { wake })
      lastBeat = t
    }, HEARTBEAT_MS))
    this.timers.push(setInterval(() => this.tickCards(), CARD_TICK_MS))
    await this.catchUp('startup')
  }

  async shutdown(signal) {
    if (this.stopping) return
    this.stopping = true
    const draining=this.inflight().filter(Boolean)
    const child=this.lark
    if(child?.once&&child.exitCode==null&&child.signalCode==null)
      draining.push(new Promise(resolve=>child.once('close',resolve)))
    this.emit('onShutdown')
    log(`chat 收到 ${signal}，退出`)
    for (const t of this.timers) { clearTimeout(t); clearInterval(t) }
    if (this.lark) { try { this.lark.kill('SIGTERM') } catch {} }
    const curs = [...this.running.values()].filter(cur=>!(cur.execution&&this.attachRemote&&!cur.finished&&!cur.stopReason))
    for (const cur of curs) { cur.stopReason = 'shutdown'; cur.handle?.stop('shutdown') }
    if (curs.length||draining.length) {
      let t
      await Promise.race([Promise.allSettled([...draining,...curs.map((c) => c.done)]), new Promise((r) => { t = setTimeout(r, 8000) })]) // launchd 默认 20 秒后 SIGKILL
      clearTimeout(t)
    }
    this.save()
  }
}
Object.assign(ChatDaemon.prototype, cardMethods, threadMethods, intakeMethods)

export function parseChatArgs(argv) {
  const o = { stdin: false, noSend: false, fakeClaude: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--stdin') o.stdin = true
    else if (a === '--no-send') o.noSend = true
    else if (a === '--fake-claude') o.fakeClaude = argv[++i]
    else if (a.startsWith('--fake-claude=')) o.fakeClaude = a.slice(14)
    else throw new Error(`her chat 未知参数：${a}（可用 --stdin --no-send --fake-claude <path>）`)
  }
  if (o.fakeClaude === undefined) throw new Error('--fake-claude 需要一个路径')
  if (o.fakeClaude) o.fakeClaude = path.resolve(o.fakeClaude) // claude 的 cwd 是 chat.cwd，相对路径会找错
  return o
}

// --no-send 调试时不上传头像（上传也是真实的飞书接口）
const noSendIcon = (companion, noSend) => (companion && noSend ? { ...companion, iconKey: async () => null } : companion)

// her chat 入口：拿锁 → 启动 → 事件流（lark-cli 或 stdin）。stdin 读完且队列跑完后退出。
export async function runChat(argv = [], requestTurn) {
  const opts = parseChatArgs(argv)
  // --no-send：这个进程里的 ask()（交接摘要等）兜底时也不推故障/恢复卡片（fallback.mjs 看 HER_NO_SEND）
  if (opts.noSend) process.env.HER_NO_SEND = '1'
  const release = acquireLock(LOCK_FILE, { cmd: /\bher\b.*\bchat\b/ }) // 断电后残留的锁：pid 被复用/早于开机/命令行不是 her chat 都算陈旧
  if (!release) throw new Error(`已有 her chat 在运行（${LOCK_FILE}）`)
  const { chatCompanion } = await import('./control.mjs')
  const live = !opts.stdin && !opts.noSend
  if(live && !opts.fakeClaude && process.env.HER_OFFLINE!=='1'){
    try{migrate()}catch(e){release();throw e}
  }
  if(live&&process.env.HER_EDGE_DIR){
    const {bindSummaryTools}=await import('../infrastructure/models/gateway.mjs')
    bindSummaryTools(await import('../channels/mcp/brain-server.mjs'),await import('../channels/mcp/mail-server.mjs'))
  }
  const mail = config.companion.enabled && config.companion.mail.enabled && live
  const { pollInbox } = mail ? await import('../tools/mail/outbound.mjs') : {}
  // mcp-bridge：假 claude（测试）不接；启动时先预热一次目录缓存（第一次拉要 1-2 秒），不等它
  const tb = config.chat.mcpBridge?.enabled && !opts.fakeClaude ? await import('../tools/work/mcpbridge.mjs') : null
  if (tb) tb.chatMcpBridge().catch(() => {})
  // 邮箱：私聊会话挂 mail MCP（her mcp-mail）+ 草稿预览/「发」；凭据缺失时 tools() 返回空，不挂。--stdin / --no-send（调试）：「发」只走流程，不调 Gmail 发送（dryRun）
  const mailHooks = config.mail?.enabled && !opts.fakeClaude ? (await import('../tools/mail/index.mjs')).chatMail({ server: mailServer(), dryRun: !live }) : null
  const daemon = new ChatDaemon({
    ...(live&&process.env.HER_EDGE_DIR?{attachRemote:opts=>pool.run(opts),runFn:opts=>pool.run({...opts,choose:chooseDevice,engine:'claude',area:opts.area??policy.placement([],'claude').area}),fallbackFn:opts=>pool.run({...opts,choose:chooseDevice,engine:'codex'}),routeFn:chooseRoute}:{}),
    personal: live && !opts.fakeClaude && config.companion.enabled ? (await import('./runtime.mjs')).privateRuntime(requestTurn) : null,
    io: opts.noSend ? stdoutIO() : feishuIO(), claudeBin: opts.fakeClaude, catchUp: live,
    companion: noSendIcon(chatCompanion(), opts.noSend), mailPoll: mail ? { fn: () => pollInbox(), everyMs: (config.companion.mail.pollMin || 5) * 60000 } : null,
    mcpBridge: tb ? () => tb.chatMcpBridge() : null, mail: mailHooks, runSchedules: live,
    gate: live && config.companion.enabled && (config.gate?.enabled || config.companion.proactive?.enabled) ? (await import('../life/initiative/index.mjs')).chatGate() : null, // 主动引擎：事件提醒（/companion gate off 运行时关）+ 主动关心（/companion pause 暂停）
    health: live ? async () => { const h = await import('../infrastructure/health.mjs'); return h.health(await h.gatherFacts()) } : null,
    brainInbox: live ? (await import('../memory/inbox.mjs')).chatInbox() : null, // brain inbox 卡片的「合 1 3」/「丢 2」
    partialHandoffs: { idleMin: config.handoff?.idleMin ?? 20, max: config.handoff?.chatMaxPerSweep ?? 2 },
    ...(live ? { restartFlag: RESTART_FLAG, restartFn: () => spawnRestartChat() } : {}),
    ...(opts.fakeClaude ? { fallbackFn: null } : {}), // 假 claude 测错误路径时不要悄悄起真的 codex
  })
  let exiting = false
  const exit = async (signal, code = 0) => {
    if (exiting) return
    exiting = true
    await daemon.shutdown(signal)
    release()
    process.exit(code)
  }
  process.on('SIGTERM', () => exit('SIGTERM'))
  process.on('SIGINT', () => exit('SIGINT'))
  process.on('SIGHUP', () => exit('SIGHUP'))
  process.on('unhandledRejection', (e) => log(`chat 未处理的异常：${redact(e?.stack || String(e))}`))
  // 未捕获的异常会让进程直接退出，claude 在独立进程组里不会跟着死：先走优雅退出把它终止
  process.on('uncaughtException', (e) => { log(`chat 未捕获的异常，退出：${redact(e?.stack || String(e))}`); exit('uncaughtException', 1) })
  log(`chat 启动（${opts.stdin ? 'stdin' : 'lark-cli'}${opts.noSend ? '，不发送' : ''}${opts.fakeClaude ? `，假 claude ${opts.fakeClaude}` : ''}）cwd=${daemon.cfg.cwd}`)
  if (opts.stdin) {
    await daemon.start()
    await daemon.consumeStdin(process.stdin)
    await exit('stdin-eof')
    return 0
  }
  daemon.startLark()
  await daemon.start()
  return new Promise(() => {}) // 常驻，由信号退出
}
