// 任务注册、运行与调度。her tick：到点且今天没成功的任务依次补跑；失败按退避重试（30 分钟起逐次加倍，最长 8 小时），连续失败 48 小时放弃（retry.mjs）。
// 锁按任务分（~/.her/locks/<任务>.lock，手动 her run 也拿同一把）：前一个 tick 里 distill 卡住时，后面的 tick 照样跑到点的 repo-digest / todo
// （2026-12-14 事故：全局 tick.lock 被睡眠中挂住的 distill 占到第二天 10:14）。state.json 的读-改-写有自己的短锁（state.update）。
// 断网（NetworkError）不算任务失败：不记次数、不发失败卡片，联网后下一次 tick 照常跑。
import {agentRuntime} from '../../tasks/runtime.mjs'
import {scheduledCheckpoint} from '../storage/state.mjs'
import { config } from '../config.mjs'
import * as state from './state.mjs'
import { upsertJournal, upsertInbox, writeBrain, takeWrites, commitBrain, BRAIN_ROOT } from '../../memory/brain.mjs'
import { sendCard, cardsFor } from '../../tools/feishu/feishu.mjs'
import { localDate, localHM, isoLocal, isWeekend, addDays, writeFileAtomic, log, logThrottled, redact, clip } from '../util.mjs'
import path from 'node:path'
import { canRetry, exhausted, nextRetryAt } from '../retry.mjs'

export const JOBS = {
  'repo-digest': () => import('../../tasks/scheduled/repo-digest.mjs'),
  todo: () => import('../../tasks/scheduled/todo.mjs'),
  'daily-report': () => import('../../tasks/scheduled/daily-report.mjs'),
  distill: () => import('../../memory/distill.mjs'),
  inbox: () => import('../../memory/review.mjs'),
  companion: () => import('../../life/initiative/check.mjs'), // Companion 的主动关心：不按 config.jobs 定点跑，由常驻 her chat 的主动引擎（src/life/initiative/）每 30 分钟检查；这里登记是为了 her run companion [--dry-run]
}

// 推送卡片统一带 Companion 头像（取不到就不带）
const companionIcon = async () => {
  if (!config.companion?.enabled) return null
  const { portraitKey } = await import('../../tools/feishu/portrait.mjs')
  return portraitKey()
}

const runsOn = (c, date) => c.weekends !== false || !isWeekend(date)

// catchUp 任务：上次成功之后、今天之前，最近一个本该运行却没跑成的日子（最多回看 7 天；从没成功过不补）
export function missedDate(c, lastSuccessDate, today) {
  if (!c.catchUp || !lastSuccessDate) return null
  for (let d = addDays(today, -1); d > lastSuccessDate && d >= addDays(today, -7); d = addDays(d, -1)) if (runsOn(c, d)) return d
  return null
}

// 任务失败的退避：tick 每 30 分钟一次，base 留 5 分钟余量（09:31 失败，10:00 那次 tick 就能重试）
export const JOB_RETRY = { baseMs: 25 * 60000, maxMs: 8 * 3600000 }
// 这个任务这个日期的连续失败记录（没有 = null）
const failureOf = (st, name, date) => { const a = st.jobs[name]?.attempts; return a?.date === date ? a : null }

// 纯函数：此刻该跑的任务 [{name, date, catchUp}]，补跑排在前面，其余按计划时间排序；在退避中 / 已放弃的跳过
export function dueJobs(now, st, jobsCfg = config.jobs, registry = JOBS) {
  const today = localDate(now)
  const hm = localHM(now)
  const out = []
  const ok = (name, date) => canRetry(failureOf(st, name, date), now.getTime(), JOB_RETRY)
  for (const [name, c] of Object.entries(jobsCfg)) {
    if (!registry[name] || !c.at) continue
    const last = st.jobs[name]?.lastSuccessDate
    const missed = missedDate(c, last, today)
    if (missed && ok(name, missed)) out.push({ name, date: missed, catchUp: true, at: '00:00' })
    if (hm >= c.at && runsOn(c, today) && last !== today && ok(name, today)) out.push({ name, date: today, catchUp: false, at: c.at })
  }
  return out.sort((a, b) => a.at.localeCompare(b.at)).map(({ at, ...j }) => j)
}

// her status 用：今天这次运行的失败情况（没失败返回 ''）
export function retryNote(st, name, date) {
  const a = failureOf(st, name, date)
  if (!a) return ''
  if (exhausted(a, JOB_RETRY)) return `  连续失败 ${a.count} 次，已放弃自动重试（her run ${name}）`
  return `  连续失败 ${a.count} 次${a.lastAt ? `，${localHM(new Date(nextRetryAt(a, JOB_RETRY)))} 后重试` : ''}`
}

function printResult(name, res, explicitDate) {
  const out = [`===== ${name}（dry-run）: ${res.summary} =====`]
  for (const c of res.card ? cardsFor(res.card.title, res.card.markdown, res.card.template, { note: res.card.note }) : []) {
    out.push(`\n--- 私信卡片「${c.header.title.content}」(${Buffer.byteLength(JSON.stringify(c))} bytes) ---\n${c.body.elements[0].content}`)
  }
  if (res.journal && !res.card) out.push(`\n--- journal ## ${res.journal.heading} ---\n${redact(res.journal.body)}`)
  if (res.inbox) out.push(`\n--- inbox/${res.inbox.date}.md ## ${res.inbox.heading} ---\n${redact(res.inbox.body)}`)
  for (const f of res.files || []) out.push(`\n--- 将写入 ${f.path}（${f.content.length} 字符）---`)
  if (res.watermark) out.push(explicitDate ? '\n--- 指定了 --date：不会推进调度状态 ---' : `\n--- 水位线将更新为 ${res.watermark} ---`)
  process.stdout.write(out.join('\n') + '\n')
}

const isBrainPath = (f) => path.resolve(f).startsWith(path.resolve(BRAIN_ROOT) + path.sep)

// 运行一个任务；dry-run 只打印，不发私信、不改 state、不写 brain。
// 非 dry-run 必须持有这个任务的锁：tick 里调用时传 locked=true，手动 her run 时这里自己拿锁。
export async function runJob(name, { date, explicitDate = false, catchUp = false, dryRun = false, now = new Date(), locked = false, registry = JOBS, send = sendCard } = {}) {
  if (!registry[name]) throw new Error(`未知任务：${name}（可选：${Object.keys(registry).join(', ')}）`)
  let release = null
  if (!dryRun && !locked) {
    release = state.acquireLock(state.jobLockFile(name))
    if (!release) throw new Error(`${name} 正在运行（~/.her/locks/${name}.lock），稍后再试`)
  }
  async function execute(){
    const mod = await registry[name]()
    date ||= localDate(now)
    log(`▶ ${name} date=${date}${catchUp ? ' 补跑' : ''}${dryRun ? ' dry-run' : ''}`)
    takeWrites() // 清掉之前残留的写入记录
    const jobState = state.load().jobs[name] || {}
    const res = await mod.run({ date, explicitDate, catchUp, now, dryRun, jobState })
    if (dryRun) { printResult(name, res, explicitDate); return res }

    for (const f of res.files || []) (isBrainPath(f.path) ? writeBrain(f.path, f.content) : writeFileAtomic(f.path, f.content))
    if (res.journal) upsertJournal(res.journal.date, res.journal.heading, res.journal.body)
    if (res.inbox) upsertInbox(res.inbox.date, res.inbox.heading, res.inbox.body)
    const written = takeWrites()
    await commitBrain(written, `her ${name} ${date}`).catch((e) => log(`brain git 提交失败（不影响任务）：${e.message}`))
    if (res.card) {
      const ids = await send(res.card.title, res.card.markdown, { template: res.card.template, note: res.card.note || '', icon: await companionIcon() })
      if (res.onSent) try { res.onSent(Array.isArray(ids) ? ids : []) } catch (e) { log(`${name}：记录卡片失败：${e.message}`) } // inbox：记下卡片 id，回复「合 1」时对得上
    }
    // 手动指定 --date 是"补看某天"，不推进调度状态
    if (!explicitDate) state.update((st) => state.recordSuccess(st, name, { date, at: isoLocal(now), watermark: res.watermark }))
    log(`✔ ${name}：${res.summary}`)
    return res
  }
  try {
    if(dryRun)return await execute()
    const agent=agentRuntime({checkpoint:scheduledCheckpoint})
    const receipt=await agent.session().run({tool:'schedule',operation:name},{},async()=>{
      const result=await execute()
      return {committed:true,result}
    })
    if(!receipt.committed)throw Error('未能登记定时任务，未执行')
    return receipt.result
  } finally {
    release?.()
  }
}

// 一个任务一把锁：拿不到（别的 tick / her run 正在跑它）就跳过；拿到后按最新的 state 再确认一次还该跑（别的进程可能刚跑完）
// sweepFn：增量交接（handoff.sweepHandoffs）；测试环境（HER_OFFLINE=1）默认不跑（会扫真实的 ~/.claude/projects）
const defaultSweep = process.env.HER_OFFLINE === '1' ? null : async () => (await import('../terminal/handoff.mjs')).sweepHandoffs()
export async function tick({ now = new Date(), sweepFn = defaultSweep, jobsCfg = config.jobs, registry = JOBS, send = sendCard } = {}) {
  const due = dueJobs(now, state.load(), jobsCfg, registry)
  if (!due.length) log('tick：没有到点的任务')
  const onWarn = (name) => (h) => log(`⚠️ ${name} 的锁被 pid ${h.pid} 持有已超过 3 小时，仍在运行，不接管`)
  for (const { name, date, catchUp } of due) {
    const release = state.acquireLock(state.jobLockFile(name), { onWarn: onWarn(name) })
    if (!release) { log(`${name} 正在别的进程里运行，这次跳过`); continue }
    try {
      if (!dueJobs(now, state.load(), jobsCfg, registry).some((d) => d.name === name && d.date === date)) continue
      await runJob(name, { date, catchUp, now: new Date(), locked: true, registry, send })
    } catch (e) {
      const msg = redact(e.message || String(e))
      if (e.network) { logThrottled(`tick-net:${name}`, `${name}：网络不可用，这次不跑（不记失败），联网后下次 tick 再跑：${msg}`); continue }
      const a = state.update((st) => state.recordFailure(st, name, { date, at: isoLocal(new Date()), error: msg }))
      const last = exhausted(a, JOB_RETRY)
      log(`✘ ${name}${catchUp ? `（补跑 ${date}）` : ''} 连续第 ${a.count} 次失败${last ? '，48 小时都没成功，放弃自动重试' : `，${localHM(new Date(nextRetryAt(a, JOB_RETRY)))} 后重试`}：${msg}`)
      // 卡片只发第一次失败和放弃时；中间的重试只记日志
      if (a.count === 1 || last) {
        await send(`her：${name} ${last ? '连续失败 48 小时，已放弃' : '失败'}`,
          `${clip(msg, 1500)}\n\n${last ? '不再自动重试，修好后可手动 `her run ' + name + '`。' : '会自动重试（间隔 30 分钟起逐次加倍，最长 8 小时一次），连续失败 48 小时才放弃；修好后也可手动 `her run ' + name + '`。'}\n日志：~/.her/logs/`, { template: 'red', icon: await companionIcon() })
          .catch((err) => log(`失败通知也没发出去：${err.message}`))
      }
    } finally {
      release()
    }
  }
  if (sweepFn) { // 增量交接：同一时间只跑一个，失败只记日志
    const release = state.acquireLock(state.jobLockFile('handoff-sweep'))
    if (!release) log('handoff sweep 正在别的进程里运行，这次跳过')
    else try { await sweepFn() } catch (e) { log(`handoff sweep 失败：${redact(e.message)}`) } finally { release() }
  }
}
