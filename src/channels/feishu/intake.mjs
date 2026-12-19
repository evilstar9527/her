// 入站事件源（ChatDaemon 的一部分，混入原型）：lark-cli event consume 事件流（断了按退避重启）、--stdin 的 NDJSON、
// 补收（启动、事件流重连、休眠唤醒、定期兜底）用 +chat-messages-list 对历史，漏掉的消息照常 accept（太旧的、状态文件坏过的只列出不执行）。
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import readline from 'node:readline'
import { childEnv, log, logThrottled, errorKind, clip, isoLocal, localStamp, mapLimit } from '../../infrastructure/util.mjs'
import { CHAT_DIR, markProcessed, acceptEvent, fromEvent, flattenHistory, selectCatchUp, STAMP_PRECISION_MS, preview } from '../../tasks/thread-state.mjs'

const CATCHUP_OVERLAP_MS = 2 * 60 * 1000
const CATCHUP_MAX_LOOKBACK_MS = 7 * 86400000

export const intakeMethods = {
  handleEvent(ev) {
    const v = acceptEvent(ev, this.cfg.ownerOpenId)
    if (!v.ok) { log(`chat 忽略 ${v.reason} sender=${ev?.sender_id || '?'} message=${ev?.message_id || '?'}`); return }
    return this.accept(fromEvent(ev), { catchUp: false })
  },

  // ---- 补收 ----
  async catchUp(reason) {
    if (!this.catchUpEnabled || this.stopping) return
    if (this.catchingUp) { this.catchUpAgain = reason; return this.catchingUp }
    this.catchingUp = (async () => {
      let r = reason
      do { this.catchUpAgain = null; await this.catchUpOnce(r) } while ((r = this.catchUpAgain))
    })().finally(() => { this.catchingUp = null })
    return this.catchingUp
  },

  // 话题里的回复：根消息在窗口内时历史接口会带上（thread_replies）；根消息更早的，对记录里的话题单独拉一次。
  // 不管 open / closed：离线期间话题可能已被闲置关闭（启动时巡检先关），在里面的回复照样要补收（会带摘要重开）。
  // 定期兜底（事件流正常时防丢）只看 maxAgeMs 内活跃过的；启动 / 唤醒 / 重连看 lookbackMs（最多 7 天）内活跃过的
  async threadReplies(maxAgeMs, lookbackMs = maxAgeMs) {
    if (typeof this.io.threadHistory !== 'function') return []
    const t = this.now()
    const ids = [...new Set(Object.values(this.threads).filter((th) => th.threadId && t - Math.max(th.lastActiveAt || 0, th.closedAt || 0) <= lookbackMs).map((th) => th.threadId))]
    const lists = await mapLimit(ids, 4, async (id) => {
      try { return (await this.io.threadHistory(id)).map((m) => ({ ...m, thread_id: m.thread_id || id })) } catch (e) { logThrottled(`chat-catchup-thread:${errorKind(e.message)}`, `chat 补收话题 ${id} 失败：${e.message}`); return [] }
    })
    return lists.flat()
  },

  async catchUpOnce(reason) {
    const t = this.now()
    const minAgeMs = reason === 'periodic' ? 60 * 1000 : 0
    const maxAgeMs = this.cfg.maxCatchUpAgeHours * 3600000
    const unsure = !!this.corrupt // 状态文件坏过：已处理记录没了，近 24h 的消息只列出来，不冒险重跑
    const from = unsure ? t - maxAgeMs : this.state.lastCatchUpAt ?? this.state.lastCreateTime
    if (from == null) { // 第一次运行：不去翻旧消息
      this.state.lastCatchUpAt = t
      this.save()
      return
    }
    const chatId = this.state.chatId || this.cfg.chatId
    const start = isoLocal(new Date(Math.max(from - CATCHUP_OVERLAP_MS, t - CATCHUP_MAX_LOOKBACK_MS)))
    let history
    try { history = flattenHistory(await this.io.history(chatId, start), await this.threadReplies(maxAgeMs, reason === 'periodic' ? maxAgeMs : CATCHUP_MAX_LOOKBACK_MS)) } catch (e) {
      this.lastCatchUp = { at: t, reason, error: e.message }
      logThrottled(`chat-catchup:${errorKind(e.message)}`, `chat 补收（${reason}）失败：${e.message}`) // 离线时每次唤醒都失败：同类错误 30 分钟最多记一条
      return
    }
    const fromMs = Math.max(from - CATCHUP_OVERLAP_MS, t - CATCHUP_MAX_LOOKBACK_MS) - STAMP_PRECISION_MS
    history = history.filter((m) => { const ct = Date.parse(`${String(m.create_time).replace(' ', 'T')}:00+08:00`); return !Number.isFinite(ct) || ct >= fromMs }) // 话题接口没有时间过滤
    const odd = history.filter((m) => m.sender?.sender_type === 'user' && m.sender?.id_type && m.sender.id_type !== 'open_id')
    if (odd.length) log(`⚠️ chat 补收：${odd.length} 条用户消息的 sender.id_type 是 ${odd[0].sender.id_type}（不是 open_id），对不上 ownerOpenId，补收会漏`)
    const { run, tooOld } = selectCatchUp(history, { owner: this.cfg.ownerOpenId, processed: this.state.processed, now: t, maxAgeMs, minAgeMs })
    this.state.lastCatchUpAt = minAgeMs ? t - minAgeMs - STAMP_PRECISION_MS : t // 跳过的"刚发的"留给下次（下次再往前重叠 2 分钟）
    this.lastCatchUp = { at: t, reason, picked: unsure ? 0 : run.length, tooOld: unsure ? run.length + tooOld.length : tooOld.length }
    this.save()
    if (run.length || tooOld.length || reason !== 'periodic') log(`chat 补收（${reason}，自 ${start}）：历史 ${history.length} 条，${unsure ? `状态文件损坏，${run.length + tooOld.length} 条只列不执行` : `执行 ${run.length}，太旧 ${tooOld.length}`}`)
    const listOnly = async (msgs, title, why) => {
      for (const m of msgs) { markProcessed(this.state, m.messageId); this.state.lastCreateTime = Math.max(this.state.lastCreateTime || 0, m.createTime) }
      this.save()
      if (msgs.length) await this.serial(() => this.reply(msgs.at(-1).messageId, title, why + msgs.map((m) => `- ${localStamp(m.createTime).slice(5)}：${preview(m.text)}`).join('\n'), 'grey'))
    }
    if (unsure) {
      this.corrupt = null
      const all = [...tooOld, ...run].sort((a, b) => a.createTime - b.createTime)
      return listOnly(all, '补收：状态丢失，这些没执行', `her chat 的状态文件损坏（可能是断电），无法确认下面 ${all.length} 条消息是否执行过，为避免重复执行都没有跑；需要的话重发：\n\n`)
    }
    if (tooOld.length) await listOnly(tooOld, '补收：这些太旧没执行', `下面 ${tooOld.length} 条消息超过 ${this.cfg.maxCatchUpAgeHours} 小时才收到，没有执行；需要的话重发：\n\n`)
    for (const m of run) await this.serial(() => this.accept(m, { catchUp: true }))
  },

  // ---- 事件流 ----
  startLark() {
    if (this.stopping) return
    const [cmd, args] = this.larkCmd
    this.stream.kind = 'lark'
    this.stream.status = '连接中'
    const startedAt = this.now()
    let child
    try {
      fs.mkdirSync(CHAT_DIR, { recursive: true })
      // stdin 保持打开：lark-cli 在无界模式下 stdin EOF 会退出（我们死了它也跟着退）
      child = spawn(cmd, args, { cwd: CHAT_DIR, env: childEnv(), stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (e) { return this.onLarkExit(null, null, e, startedAt) }
    this.lark = child
    log(`chat 事件流启动 lark-cli pid=${child.pid}`)
    child.on('error', (e) => this.onLarkExit(null, null, e, startedAt, child))
    child.on('exit', (code, signal) => this.onLarkExit(code, signal, null, startedAt, child))
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      if (!line.trim()) return
      let ev
      try { ev = JSON.parse(line) } catch { log(`chat lark-cli 输出不是 JSON：${clip(line, 120)}`); return }
      this.serial(() => this.handleEvent(ev))
    })
    readline.createInterface({ input: child.stderr }).on('line', (line) => {
      if (!line.trim()) return
      log(`lark-cli: ${clip(line, 300)}`)
      // [event] ready 只表示注册到了本地事件总线；[source] feishu-websocket: <状态> 才是到飞书的长连接
      if (/\[event\] ready\b/.test(line)) {
        if (this.stream.ws !== 'connected') this.stream.status = '已注册到事件总线（等待长连接）'
        this.stream.since = this.now()
        this.catchUp(this.stream.ready++ > 0 ? 'reconnect' : 'ready') // 启动补收可能早于 ready 就做完了，ready 后再对一次（重叠的会去重）
      }
      const ws = line.match(/\[source\]\s*feishu-websocket:\s*(\S+)/)
      if (ws) {
        const st = ws[1].toLowerCase()
        const wasDown = this.stream.ws != null && this.stream.ws !== 'connected'
        this.stream.ws = st
        this.stream.status = st === 'connected' ? '已连接' : `长连接 ${st}`
        this.stream.since = this.now()
        if (st === 'connected' && wasDown) this.catchUp('reconnect') // 总线内部重连（如休眠后）不会再打 ready
      }
    })
  },

  onLarkExit(code, signal, err, startedAt, child) {
    if (child && child !== this.lark) return
    if (child) { if (child.exited) return; child.exited = true }
    this.lark = null
    this.stream.ws = null
    this.stream.status = `已断开（${err ? err.message : signal || `exit ${code}`}）`
    this.stream.since = this.now()
    if (this.stopping) return
    if (this.now() - startedAt > 60000) this.backoff = 0 // 稳定跑过一阵再挂，从 1 秒重新退避
    const delay = Math.min(60000, 1000 * 2 ** (this.backoff || 0))
    this.backoff = (this.backoff || 0) + 1
    this.stream.restarts++
    log(`chat 事件流退出（${err ? err.message : signal || `exit ${code}`}），${delay / 1000}s 后重启`)
    this.timers.push(setTimeout(() => this.startLark(), delay))
  },

  async consumeStdin(input) {
    this.stream = { kind: 'stdin', status: 'stdin', since: this.now(), restarts: 0, ready: 1 }
    const rl = readline.createInterface({ input })
    for await (const line of rl) {
      if (!line.trim()) continue
      let ev
      try { ev = JSON.parse(line) } catch { log(`chat stdin 不是 JSON：${clip(line, 120)}`); continue }
      this.serial(() => this.handleEvent(ev))
    }
    await this.chain
    await this.idle()
    await Promise.allSettled([...this.handoffs.values()]) // stdin 模式退出前等交接摘要写完
  },
}
