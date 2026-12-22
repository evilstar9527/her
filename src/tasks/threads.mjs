// 话题生命周期（ChatDaemon 的一部分，混入原型）：关闭 → 交接摘要（含进行中话题的增量交接）→ 清理。
// 闲置超过 chat.closeIdleHours、上下文超过 chat.closeContextTokens → 关闭，交接摘要写 journal；
// 已关闭且交接完成超过 chat.cleanupDays → 删掉会话 jsonl、话题记录、outbox。巡检在启动时和每 10 分钟（心跳里）跑一次。
import {drainHandoffs,trackHandoff,auditHandoffs} from './handoff-queue.mjs'
import fs from 'node:fs'
import path from 'node:path'
import { findTranscript } from '../infrastructure/terminal/handoff.mjs'
import { GIVE_UP_MS, canRetry, exhausted, noteFailure } from '../infrastructure/retry.mjs'
import { log, logThrottled, redact } from '../infrastructure/util.mjs'
import { safeName } from './run-session.mjs'

const HANDOFF_RETRY = { baseMs: 10 * 60000, maxMs: 4 * 3600000 } // 交接摘要失败的退避（巡检 10 分钟一次），48 小时后放弃
const SUMMARY_KEEP = 2000
const keepTail = (s, n) => (s.length > n ? `…${s.slice(-n)}` : s)
// 交接进度只对当前会话有效（重开 / --resume 失败换了新会话就从头）
const progressOf = (t, sid) => (t.handoffProgress?.sid === sid ? t.handoffProgress : null)
const progressArgs = (prog) => (prog?.end ? { after: prog.end, cont: (prog.parts || 0) > 0 } : {})
const addSummary = (t, s) => { if (s) t.handoffSummary = t.handoffSummary ? keepTail(`${t.handoffSummary}\n${s}`, SUMMARY_KEEP) : s }

// 启动时：旧版按次数放弃的交接（断网时 DNS 检查说"通"，一晚上失败 5 次就放弃了）：关闭不到 48 小时的改回按时间重试
export function upgradeThreads(threads, now) {
  for (const th of Object.values(threads || {})) {
    if (th.handoffFailed && !th.handoffFail && th.closedAt && now - th.closedAt < GIVE_UP_MS) Object.assign(th, { handoffFailed: false, pendingHandoff: true, handoffFail: { since: th.closedAt, count: th.handoffAttempts || 0, lastAt: th.closedAt } })
    delete th.handoffAttempts
  }
}

export const threadMethods = {
  closeThread(key, reason) {
    const t = this.thread(key)
    if (!t || t.status === 'closed') return
    Object.assign(t, { status: 'closed', closedAt: this.now(), closeReason: reason, pendingHandoff: true }) // 先落盘：摘要没写完就重启，start() 里补做
    this.save()
    log(`chat 关闭话题 ${key.slice(-8)}「${t.title}」（${reason}）`)
    return this.runHandoff(key)
  },

  // 交接摘要：短会话（只有 1 轮且回复 < 200 字）、没有会话的直接标记完成不写 journal；失败按退避在巡检里重试，远程交接超过 48 小时后低频重试。
  // partial：进行中的话题闲置 ≥ handoff.idleMin 分钟时先写一段增量交接（巡检里调；之前全靠关闭时写，话题开着就一直没有）。
  // 进度按会话记在 t.handoffProgress = { sid, end, parts }：之后（增量或关闭时）只总结 end 之后的部分，标题加"（续）"
  runHandoff(key, { partial = false } = {}) {
    if (this.handoffs.has(key)) {
      if (!partial && this.partialKeys.has(key)) return this.handoffs.get(key).then(() => this.runHandoff(key)) // 增量还在写：写完再做关闭时的
      return this.handoffs.get(key)
    }
    const t = this.thread(key)
    if (partial) { if (!t || t.status !== 'open' || !t.sessionId) return Promise.resolve(null) } else {
      if (!t || t.status !== 'closed' || t.handoffDone) { if (t) t.pendingHandoff = false; return Promise.resolve(null) }
      if (!t.sessionId || (!t.route && t.turns != null && t.turns <= 1 && (t.lastReplyChars || 0) < 200 && !t.gptTurns?.length)) { // turns 未知（升级前的会话）：交给 handoff 按会话记录判断短会话
        Object.assign(t, { handoffDone: true, pendingHandoff: false })
        this.save()
        return Promise.resolve(null)
      }
    }
    const sid = t.sessionId
    const startedAt = this.now()
    const prog = progressOf(t, sid)
    const gptTurns = t.gptTurns?.length ? [...t.gptTurns] : null // GPT 代答的几轮不在 claude 的会话记录里，交接时一起带上
    const routed=t.route?[...(t.unsummarized??[]),...(t.routeTurns??[])]:null
    const p = Promise.resolve()
      .then(() => this.handoffFn({ sessionId: sid, startedAt: t.createdAt, lastActiveAt: t.lastActiveAt, cwd: t.cwd || this.cfg.cwd, topic: t.title, ...(t.turns == null ? { checkShort: true } : {}), ...(routed ? { routeTurns:routed, force:!partial } : gptTurns ? { gptTurns } : {}), ...progressArgs(prog), ...(partial ? { partial: true } : {}) }))
      .then((r) => {
        trackHandoff(t,r)
        if(routed&&t.sessionId!==sid){
          if(r?.end&&t.deferredHandoffs){
            for(const j of t.deferredHandoffs)if(j.sessionId===sid){
              j.routeTurns=j.routeTurns.filter(m=>!m.ts||Date.parse(m.ts)>Date.parse(r.end))
              j.cont=true
            }
            t.deferredHandoffs=t.deferredHandoffs.filter(j=>j.routeTurns.length)
          }
          this.save()
          return r
        }
        if(routed&&r?.end&&t.unsummarized)t.unsummarized=t.unsummarized.filter(m=>!(Date.parse(m.ts)<=Date.parse(r.end)))
        addSummary(t, r?.summary)
        if (r?.end) t.handoffProgress = { sid, end: r.end, parts: (prog?.parts || 0) + 1 }
        if (partial) Object.assign(t, { handoffCheckedAt: startedAt, partialFail: null }) // 没新内容 / 新增部分太短也记下：之后有新活动才再看
        else if (t.sessionId === sid && t.status === 'closed') Object.assign(t, { handoffDone: true, pendingHandoff: false, handoffFailed:false, handoffFail:null })
        else t.keepSessions = (t.keepSessions || []).filter((x) => x !== sid) // 等交接期间话题已重开：这个旧会话交接成了，可以随话题清理
        this.save()
        return r || null
      }, (e) => {
        if(routed&&t.sessionId!==sid)return null
        if (e?.network) { logThrottled('chat-handoff:network', `chat 交接摘要：网络不可用，下次巡检再试（不算失败）：${redact(e.message)}`); return null }
        if (partial) { // 增量失败只影响增量（退避后再试，48 小时放弃）；关闭时照常写
          t.partialFail = noteFailure(t.partialFail, this.now())
          if(process.env.HER_EDGE_DIR)t.partialFail.transport='http'
          log(`chat 增量交接失败（话题 ${key.slice(-8)}，连续第 ${t.partialFail.count} 次）：${redact(e.message)}`)
          this.save()
          return null
        }
        t.handoffFail = noteFailure(t.handoffFail, this.now())
        const last = exhausted(t.handoffFail, HANDOFF_RETRY)
        if (last) { t.pendingHandoff = false; t.handoffFailed = true }
        log(`chat 交接摘要失败（话题 ${key.slice(-8)}，连续第 ${t.handoffFail.count} 次${last ? '，已超过 48 小时' : ''}）：${redact(e.message)}`)
        this.save()
        return null
      })
      .finally(() => { this.handoffs.delete(key); this.partialKeys.delete(key) })
    this.handoffs.set(key, p)
    if (partial) this.partialKeys.add(key)
    return p
  },

  // 这些话题的交接摘要还在生成就限时等一下（拿到了就能放进上下文）：重开时等它自己的，新会话等刚关闭的
  async awaitHandoffs(keys, waitMs = (this.cfg.handoffWaitSec ?? 30) * 1000) {
    const ps = keys.map((k) => this.handoffs.get(k)).filter(Boolean)
    if (!ps.length || !(waitMs > 0)) return
    let tm
    const r = await Promise.race([Promise.allSettled(ps), new Promise((res) => { tm = setTimeout(() => res('timeout'), waitMs) })])
    clearTimeout(tm)
    if (r === 'timeout') log(`chat 交接摘要（${keys.map((k) => k.slice(-8)).join(', ')}）超过 ${waitMs / 1000}s 还没好，先不带`)
  },

  // 被换掉的会话（--resume 失败后开了新会话）：记进 pastSessions，在单独交接成功前留在 keepSessions 里不清理
  dropSession(key, sid) {
    const t = this.thread(key)
    if (!t || !sid) return
    t.pastSessions = [...new Set([...(t.pastSessions || []), sid])]
    t.keepSessions = [...new Set([...(t.keepSessions || []), sid])]
    this.save()
    Promise.resolve()
      .then(() => this.handoffFn({ sessionId: sid, startedAt: t.createdAt, lastActiveAt: t.lastActiveAt, cwd: t.cwd || this.cfg.cwd, topic: t.title, ...progressArgs(progressOf(t, sid)) }))
      .then((r) => {
        addSummary(t, r?.summary)
        t.keepSessions = (t.keepSessions || []).filter((x) => x !== sid)
        this.save()
      }, (e) => log(`chat 旧会话 ${String(sid).slice(0, 8)} 交接失败（保留会话记录不清理）：${redact(e.message)}`))
  },

  // 巡检（启动时 + 每 10 分钟）：闲置关闭 → 补做交接 → 增量交接 → 清理
  sweep() {
    const t = this.now()
    const busy = (key) => this.running.has(key) || this.queue.some((j) => j.threadKey === key)
    const idleMs = (this.cfg.closeIdleHours ?? 4) * 3600000
    for (const th of Object.values(this.threads)) {
      if (th.status === 'open' && idleMs > 0 && !busy(th.key) && t - (th.lastActiveAt || 0) > idleMs) this.closeThread(th.key, 'idle')
    }
    for (const th of Object.values(this.threads)) if (th.status === 'closed' && th.pendingHandoff && !th.handoffDone && canRetry(th.handoffFail, t, HANDOFF_RETRY)) this.runHandoff(th.key)
    if (this.partialHandoffs) { // 进行中的话题闲置够久、之后有新活动：先写一段增量交接（每次巡检最多 max 个，最久没动的先）
      const { idleMin = 20, max = 2 } = this.partialHandoffs
      const due = Object.values(this.threads).filter((th) => th.status === 'open' && th.sessionId && !busy(th.key) && !this.handoffs.has(th.key)
        && t - (th.lastActiveAt || 0) >= idleMin * 60000 && (th.lastActiveAt || 0) > (th.handoffCheckedAt || 0) && (process.env.HER_EDGE_DIR&&th.partialFail?.count&&!th.partialFail.transport || canRetry(th.partialFail, t, th.route?{...HANDOFF_RETRY,giveUpMs:Infinity}:HANDOFF_RETRY)))
      for (const th of due.sort((a, b) => (a.lastActiveAt || 0) - (b.lastActiveAt || 0)).slice(0, max)) this.runHandoff(th.key, { partial: true })
    }
    for(const th of Object.values(this.threads)){
      if(auditHandoffs(th))this.save()
      if(th.deferredHandoffs?.length)void drainHandoffs(this,th).catch(()=>log('交接队列保存失败'))
      if(th.route&&th.handoffFailed&&!th.handoffDone&&th.status==='closed'&&t-(th.handoffFail?.lastAt??0)>=14400000)this.runHandoff(th.key)
    }
    this.cleanup()
  },

  // 已关闭且交接完成超过 cleanupDays：删会话 jsonl（及同名目录）、outbox、话题记录。只删话题表里登记的（chat 自己建的）会话
  cleanup() {
    const days = this.cfg.cleanupDays ?? 7
    if (!(days > 0)) return
    const t = this.now()
    let changed = false
    for (const th of Object.values(this.threads)) {
      if (th.missingHandoffs || th.deferredHandoffs?.length || th.status !== 'closed' || !th.handoffDone || !th.closedAt || t - th.closedAt < days * 86400000 || this.running.has(th.key)) continue
      const keep = new Set(th.keepSessions || [])
      for (const sid of new Set([th.route ? null : th.sessionId, ...(th.pastSessions || [])].filter((x) => x && !keep.has(x)))) this.removeSession(sid, th.cwd || this.cfg.cwd)
      try { fs.rmSync(path.join(this.outboxRoot, safeName(th.key)), { recursive: true, force: true }) } catch {}
      delete this.threads[th.key]
      changed = true
      log(`chat 清理话题 ${th.key.slice(-8)}「${th.title}」`)
    }
    if (changed) this.save()
  },

  removeSession(sid, cwd) {
    if (!/^[A-Za-z0-9_-]+$/.test(sid)) return
    const file = findTranscript(sid, cwd, this.projectsRoot)
    const root = path.resolve(this.projectsRoot)
    if (!file || !path.resolve(file).startsWith(root + path.sep) || path.basename(file) !== `${sid}.jsonl`) return
    try { fs.rmSync(file, { force: true }) } catch (e) { log(`chat 删除会话记录失败：${e.message}`) }
    const dir = file.slice(0, -'.jsonl'.length)
    try { if (fs.statSync(dir).isDirectory()) fs.rmSync(dir, { recursive: true, force: true }) } catch {}
  },
}
