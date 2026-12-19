// ~/.her/state.json：每个任务上次成功的日期/时间、水位线、连续失败记录。原子写；读-改-写在 state.json.lock 里（毫秒级）。
// 任务锁按任务分（~/.her/locks/<任务>.lock）：一个任务卡住（2026-12-14：distill 睡眠中挂了 12 小时）不挡别的任务。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { STATE_DIR } from '../config.mjs'
import { readJSON, writeFileAtomic } from '../util.mjs'
import { noteFailure } from '../retry.mjs'

export const STATE_FILE = path.join(STATE_DIR, 'state.json')
export const LOCKS_DIR = path.join(STATE_DIR, 'locks')
export const jobLockFile = (name, dir = LOCKS_DIR) => path.join(dir, `${String(name).replace(/[^\w-]/g, '_')}.lock`)

export const load = (file = STATE_FILE) => readJSON(file, { jobs: {} })
export const save = (state, file = STATE_FILE) => writeFileAtomic(file, JSON.stringify(state, null, 2) + '\n')
export const job = (state, name) => (state.jobs[name] ||= {})

// 读-改-写：持 <file>.lock 重新读盘再只改当前任务的字段，避免拿着几分钟前的快照整份覆盖别人的更新（几个 tick 进程可能同时在跑不同任务）
export function update(fn, file = STATE_FILE) {
  return withLockSync(`${file}.lock`, () => {
    const st = load(file)
    const r = fn(st)
    save(st, file)
    return r
  })
}

export function recordSuccess(state, name, { date, at, watermark }) {
  const j = job(state, name)
  Object.assign(j, { lastSuccessDate: date, lastSuccessAt: at, lastError: null })
  if (watermark) j.watermark = watermark
}

// 失败按运行日期记一段连续失败 { date, since, count, lastAt }（retry.mjs：退避重试，48 小时后放弃）；换了日期重新算。返回这条记录
export function recordFailure(state, name, { date, at, error, now = Date.now() }) {
  const j = job(state, name)
  j.attempts = { date, ...noteFailure(j.attempts?.date === date ? j.attempts : null, now) }
  j.lastError = { at, message: String(error).slice(0, 1000) }
  return j.attempts
}

export const attemptsOn = (state, name, date) => {
  const a = state.jobs[name]?.attempts
  return a?.date === date ? a.count : 0
}

const alive = (pid) => { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }
const readRaw = (file) => { try { return fs.readFileSync(file, 'utf8') } catch { return null } }
export const bootTimeMs = () => Date.now() - os.uptime() * 1000 // macOS 上 os.uptime 来自 kern.boottime
export const processCommand = (pid) => { try { return execFileSync('/bin/ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000 }).trim() } catch { return '' } }
const heldHere = new Set() // 本进程当前持有的锁文件

// 持锁记录是否已失效：进程已死；记录早于本次开机（断电/重启后 pid 被别的进程复用）；
// 记录的就是本进程 pid 却不是本进程拿的（上一个同 pid 的实例留下的）；给了 cmd 时命令行对不上。
function isStale(held, file, { bootMs, cmd, commandOf }) {
  if (!held.pid || !alive(held.pid)) return true
  if (held.at && held.at < bootMs) return true
  if (held.pid === process.pid) return !heldHere.has(file)
  if (cmd && !cmd.test(commandOf(held.pid))) return true
  return false
}

// 短锁（同步）：拿到锁执行 fn 再释放；拿不到就每 20ms 再试，超过 waitMs 抛错。只用于毫秒级的读-改-写（state.json、schedules.json、config.json）
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
export function withLockSync(lockFile, fn, { waitMs = 10000 } = {}) {
  let release = null
  for (const t0 = Date.now(); !(release = acquireLock(lockFile)); sleepSync(20)) {
    if (Date.now() - t0 > waitMs) throw new Error(`等 ${lockFile} 超时`)
  }
  try { return fn() } finally { release() }
}

// 原子建锁：内容先写进唯一的临时文件，再 link 成锁文件（EEXIST = 被占）。不会出现"锁文件已存在但还是空的"窗口
function createLock(file) {
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
  fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, at: Date.now() }))
  try { fs.linkSync(tmp, file); return true } catch (e) { if (e.code === 'EEXIST') return false; throw e } finally { try { fs.unlinkSync(tmp) } catch {} }
}
const YOUNG_MS = 5000 // 读不懂的锁文件（旧版本 openSync('wx') 之后、写入之前的空文件）新于这个时间：当作正在创建，不接管

// 拿不到锁返回 null。持锁进程还活着就绝不接管（持锁过久只告警）；持锁记录失效（见 isStale）才接管。
// 接管时先把锁文件 rename 到唯一的临时名，再核对内容和刚才读到的一致，避免两个进程同时判定陈旧、互相删掉对方的新锁。
export function acquireLock(file, { warnAfterMs = 3 * 3600 * 1000, onWarn = () => {}, cmd = null, bootMs = bootTimeMs(), commandOf = processCommand } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  for (let i = 0; i < 3; i++) {
    if (createLock(file)) {
      heldHere.add(file)
      return () => { heldHere.delete(file); try { if (readJSON(file, {}).pid === process.pid) fs.unlinkSync(file) } catch {} }
    }
    const raw = readRaw(file)
    if (raw == null) continue // 刚被释放，重试
    let held = null
    try { held = JSON.parse(raw) } catch {}
    if (!held || typeof held !== 'object') {
      let age = Infinity
      try { age = Date.now() - fs.statSync(file).mtimeMs } catch { continue }
      if (age < YOUNG_MS) return null // 正在创建中（或刚写坏）：当作被占，调用方稍后再试
      held = {}
    }
    if (!isStale(held, file, { bootMs, cmd, commandOf })) {
      if (Date.now() - (held.at || 0) > warnAfterMs) onWarn(held)
      return null
    }
    const tmp = `${file}.stale.${process.pid}.${Date.now()}`
    try { fs.renameSync(file, tmp) } catch { continue }
    if (readRaw(tmp) === raw) { try { fs.unlinkSync(tmp) } catch {} ; continue }
    // 拿到的不是刚才那把陈旧锁（别人已接管并建了新锁）：放回去，自己退出
    try { fs.linkSync(tmp, file) } catch {}
    try { fs.unlinkSync(tmp) } catch {}
    return null
  }
  return null
}
