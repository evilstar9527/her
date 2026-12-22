import {stateText,saveStateText} from '../infrastructure/storage/state.mjs'
// 通用小工具：时间（固定 +08:00）、外部命令、脱敏、日志、原子写、重试。
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { config, configError, LOG_DIR, TZ_OFFSET, TZ_OFFSET_MS } from './config.mjs'
import { terminator, deadline } from './proc.mjs'

// ---------------- 时间 ----------------
const DAY_MS = 86400000
const shift = (d) => new Date(new Date(d).getTime() + TZ_OFFSET_MS).toISOString()
export const localDate = (d = new Date()) => shift(d).slice(0, 10) // YYYY-MM-DD
export const localHM = (d = new Date()) => shift(d).slice(11, 16) // HH:MM
export const localStamp = (d = new Date()) => shift(d).slice(0, 16).replace('T', ' ') // YYYY-MM-DD HH:MM
export const isoLocal = (d) => shift(d).slice(0, 19) + TZ_OFFSET // 2026-12-11T00:00:00+08:00
export const dayStart = (date) => new Date(`${date}T00:00:00${TZ_OFFSET}`)
export const addDays = (date, n) => new Date(dayStart(date).getTime() + n * DAY_MS + TZ_OFFSET_MS).toISOString().slice(0, 10)
export const weekday = (date) => new Date(`${date}T12:00:00Z`).getUTCDay() // 0=周日
export const isWeekend = (date) => [0, 6].includes(weekday(date))
// 飞书 create_time 是本地 "YYYY-MM-DD HH:MM"
export const parseLocalStamp = (s) => new Date(`${s.replace(' ', 'T')}:00${TZ_OFFSET}`)

// ---------------- 文本 ----------------
export const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n) + '…' : s }
export const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim()
// 超长时保留开头 head 和结尾，中间标注省略
export const keepHeadTail = (s, max, head = Math.floor(max / 3)) => { s = String(s ?? ''); return s.length <= max ? s : `${s.slice(0, head)}\n…（中间省略）…\n${s.slice(-(max - head))}` }
// 第一句（话题标题用）：到第一个句末标点或换行，最多 n 字
export const firstSentence = (s, n = 30) => clip(String(s ?? '').trim().split(/[\n。！？!?]/)[0].replace(/\s+/g, ' ').trim(), n)

// ---------------- 脱敏 ----------------
// 用在三处：日志/错误信息、送进 LLM 之前（sources 层）、写 brain / 发卡片之前（最后一道闸）。
// 占位符要让模型看得懂（「我回复了一个密钥」≈ 已处理），不能只是 ***
export const MASK = '[密钥已隐去]'
const secrets = new Set()
export const registerSecret = (v) => { if (v && String(v).length >= 6) secrets.add(String(v)) }
const VALUE = String.raw`[^\s"'，,；;}　-〿一-鿿＀-￯]`
// 值要像密钥：同时有字母和数字，且不是路径/URL（"token: json.tenant_access_token"、"密码/token" 这类不算）
const looksLikeValue = (v) => /[A-Za-z]/.test(v) && /\d/.test(v) && !/^(\/|https?:)/.test(v)
const TOKEN_RES = [
  [/\b(?:t|u|ur)-[A-Za-z0-9._-]{20,}/g], // 飞书 tenant/user token
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g],
  [/\bsk-[A-Za-z0-9_-]{20,}/g], // OpenAI / Anthropic
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g], // AWS access key id
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g], // Slack
  [/\btbk_[A-Za-z0-9_-]{8,}/g], // Tool adapter
  [/\bsk_mt_[A-Za-z0-9]{16,}/g], // legacyapp-mcp key
  [/\bLTAI[A-Za-z0-9]{12,}/g], // 阿里云 AccessKey ID
  [/\b[a-z]{2,8}_(?:live|test)_[A-Za-z0-9]{16,}/g], // Stripe 风格
  [/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g], // JWT
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g],
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi],
  // 键名 + 冒号/等号/is + 值（中英文冒号；URL 里的 ?token= 不算）
  [new RegExp(String.raw`((?<![?&\w])["']?(?:app[_-]?secret|client[_-]?secret|secret(?:[_-]?key)?|api[_-]?key|access[_-]?key(?:[_-]?id)?|password|passwd|pwd|access[_-]?token|refresh[_-]?token|token|private[_-]?key)["']?\s*(?:[:=：]|\bis\b|是|为)\s*["']?)(${VALUE}{6,})`, 'gi'), looksLikeValue],
  [new RegExp(String.raw`((?<![\w-])key\s*(?:是|为)\s*["']?)(${VALUE}{16,})`, 'gi'), looksLikeValue], // "xx key 是 <随机串>"
  [new RegExp(String.raw`((?:密码|口令|密钥|秘钥|令牌|私钥)\s*(?:是|为|[:=：])?\s*)(${VALUE}{6,})`, 'g'), looksLikeValue],
]
// 兜底：32 位以上、大小写和数字混合、高熵、且不像驼峰标识符的随机串（路径/URL 片段、飞书 id、hex 摘要除外）
const LONG_RE = /(?<![\w/=?&#%.@:-])[A-Za-z0-9+/_-]{32,}={0,2}(?![\w/])/g
const ID_PREFIX = /^(om|oc|ou|on|cli|omt|ot|msg|req)_/
const entropy = (s) => { const f = {}; for (const c of s) f[c] = (f[c] || 0) + 1; return -Object.values(f).reduce((a, n) => a + (n / s.length) * Math.log2(n / s.length), 0) }
export function isRandomToken(s) {
  if (ID_PREFIX.test(s) || /^[0-9a-f_-]+$/i.test(s)) return false
  if (!/[a-z]/.test(s) || !/[A-Z]/.test(s) || !/\d/.test(s)) return false
  const wordy = (s.match(/[a-z]{4,}/g) || []).join('').length // 驼峰/蛇形标识符由长的小写片段组成
  return wordy / s.length < 0.3 && entropy(s) >= 4
}
function redactPatterns(s) {
  let out = s
  for (const [re, ok] of TOKEN_RES) {
    out = out.replace(re, (m, p1, p2) => {
      if (ok) return typeof p2 === 'string' && ok(p2) ? p1 + MASK : m
      return typeof p1 === 'string' && m.startsWith(p1) ? p1 + MASK : MASK
    })
  }
  return out.replace(LONG_RE, (m) => (isRandomToken(m.replace(/=+$/, '')) ? MASK : m))
}
export function redact(s) {
  let out = String(s ?? '')
  for (const v of secrets) out = out.split(v).join(MASK)
  return redactPatterns(out)
}
export const containsSecret = (s) => redact(s) !== String(s ?? '')

// ---------------- 日志 ----------------
export function log(...parts) {
  const line = `${localStamp()} [${process.pid}] ${redact(parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' '))}`
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true })
    fs.appendFileSync(path.join(LOG_DIR, `her-${localDate()}.log`), line + '\n')
  } catch {}
  if (process.env.HER_QUIET !== '1') process.stderr.write(line + '\n')
}
// config.json 坏了不能悄悄用默认值跑：每个进程启动时记一行（health() 也会把它列为异常）
if (configError) log(`⚠️ 配置：${configError}`)

// ---------------- 文件 ----------------
export function writeFileAtomic(file, data, mode) {
  const committed=saveStateText(file,data)
  try { exportFile(file,data,mode) }
  catch(e){if(!committed)throw e;console.error('Companion state export failed',path.basename(file))}
}
export function exportFile(file,data,mode){
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  // 先 fsync 再 rename，再 fsync 目录：断电后要么是旧文件要么是新文件，不会是空的/半截的
  const fd = fs.openSync(tmp, 'w', mode)
  try { fs.writeSync(fd, data); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  fs.renameSync(tmp, file)
  try { const dfd = fs.openSync(path.dirname(file), 'r'); try { fs.fsyncSync(dfd) } finally { fs.closeSync(dfd) } } catch {}
}
export const readText = (file, fallback = '') => { try { return stateText(file)??fallback } catch { return fallback } }
export function readJSON(file,fallback){
  let raw
  try{raw=stateText(file)}catch(e){if(e.code?.startsWith('ERR_SQLITE')||e.message==='Companion storage migration incomplete')throw e;return fallback}
  try{return JSON.parse(raw)}catch{return fallback}
}

// ---------------- 外部命令（只用 execFile，不经 shell） ----------------
export function childEnv(extra = {}) {
  const parts = [...config.extraPath, ...(process.env.PATH || '').split(':')].filter(Boolean)
  return { ...process.env, PATH: [...new Set(parts)].join(':'), ...extra }
}

// timeout 按墙钟算：Node 定时器用单调时钟，笔记本睡眠期间不走（2026-12-14 事故：90s 超时的 claude -p 墙钟跑了 8502s）。
// 所以除了普通定时器，再每 watchMs 用 clock()（默认 Date.now）看一次，醒来后发现已超时立即终止。
// group=true：子进程放进独立进程组，超时连同它起的子孙进程一起终止（SIGTERM，graceMs 后 SIGKILL），不留孤儿；正常退出后组里残留的也清掉（proc.mjs）
export function run(cmd, args, { input, timeout = 120000, cwd, env, maxBuffer = 256 * 1024 * 1024, group = false, clock = Date.now, watchMs = 5000, graceMs = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    let reason = null // 'timeout' | 'maxBuffer'
    let child, term
    const abort = (why) => { if (reason) return; reason = why; term.term() }
    try {
      child = spawn(cmd, args, { cwd, env: env || childEnv(), detached: group, stdio: ['pipe', 'pipe', 'pipe'] }) // execFile 不支持 detached，所以自己收输出
    } catch (e) { return reject(Object.assign(new Error(redact(`${path.basename(cmd)} 启动失败：${e.message}`)), { code: e.code, stdout: '', stderr: '' })) }
    term = terminator(child, { group, graceMs })
    const started = performance.now()
    const limit = deadline(timeout, () => abort('timeout'), { clock, watchMs })
    const out = [], err = []
    let size = 0
    const collect = (arr) => (d) => { size += d.length; if (size > maxBuffer) abort('maxBuffer'); else arr.push(d) }
    child.stdout.on('data', collect(out))
    child.stderr.on('data', collect(err))
    let settled = false
    const finish = (code, signal, spawnErr) => {
      if (settled) return
      settled = true
      limit.clear()
      term.reap() // 主进程退了，组里还活着的子孙一并清掉
      const stdout = Buffer.concat(out).toString('utf8')
      const stderr = Buffer.concat(err).toString('utf8')
      if (spawnErr || reason || code !== 0) {
        const what = reason === 'timeout' ? `超时 ${Math.round(limit.elapsed() / 1000)}s` : reason === 'maxBuffer' ? '输出超过上限' : spawnErr ? spawnErr.message : `exit ${code ?? signal}`
        const e = new Error(redact(`${path.basename(cmd)} ${args[0] || ''} 失败（${what}）：${clip(oneLine(stderr || stdout || spawnErr?.message || ''), 800)}`))
        e.code = reason === 'timeout' ? 'TIMEOUT' : spawnErr ? spawnErr.code : code; e.killed = reason === 'timeout'; e.stdout = stdout; e.stderr = redact(stderr)
        if (e.killed && limit.elapsed() - (performance.now() - started) > 15000) {
          e.suspended = true
          e.network = true
        }
        return reject(e)
      }
      resolve({ stdout, stderr })
    }
    child.on('error', (e) => finish(null, null, e))
    child.on('close', (code, signal) => finish(code, signal))
    child.stdin.on('error', () => {})
    if (input !== undefined) child.stdin.end(input) // 没给 input 时 stdin 保持打开（和原来 execFile 一样）
  })
}

// 同类日志限流：同一个 key 在 windowMs 内只记第一条，之后的计数，下一条带上"省略了几条"（离线时补收每 15 分钟失败一次，别刷屏）
const throttled = new Map()
export function logThrottled(key, msg, { windowMs = 30 * 60000, now = Date.now() } = {}) {
  const e = throttled.get(key)
  if (e && now - e.at < windowMs) { e.suppressed++; return false }
  log(e?.suppressed ? `${msg}（之前 ${Math.round(windowMs / 60000)} 分钟内同类 ${e.suppressed} 条已省略）` : msg)
  throttled.set(key, { at: now, suppressed: 0 })
  return true
}
// 网络类错误（DNS、断连、超时）：拿来做限流的 key、判断要不要重试
export const NETWORK_RE = /ENOTFOUND|EAI_AGAIN|getaddrinfo|no such host|lookup .* (failed|timeout)|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENETDOWN|socket hang up|fetch failed|Connection error|"subtype":\s*"(dns|transport|timeout)"|网络不可用/i
export const isNetworkError = (e) => !!e?.network || NETWORK_RE.test(String(e?.message ?? e))
// 同类错误的 key：网络类归成一类，其余取去掉数字后的前 60 字
export const errorKind = (msg) => (isNetworkError(msg) ? 'network' : oneLine(String(msg?.message ?? msg)).replace(/\d+/g, '#').slice(0, 60))

export async function retry(fn, { tries = 3, delayMs = 1000, shouldRetry = () => true } = {}) {
  let last
  for (let i = 0; i < tries; i++) {
    try { return await fn(i) } catch (e) {
      last = e
      if (i === tries - 1 || !shouldRetry(e)) break
      await new Promise((r) => setTimeout(r, delayMs * 2 ** i))
    }
  }
  throw last
}

export async function fetchJSON(url, { method = 'GET', headers = {}, body, timeoutMs = 20000, tries = 3 } = {}) {
  return retry(async () => {
    const res = await fetch(url, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await res.text()
    let json
    try { json = JSON.parse(text) } catch { json = null }
    if (res.status >= 500 || res.status === 429) throw Object.assign(new Error(`HTTP ${res.status}`), { retryable: true })
    return { status: res.status, json, text: redact(clip(text, 500)) }
  }, { tries, shouldRetry: (e) => e.retryable || e.name === 'TimeoutError' || e.name === 'TypeError' })
}

export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i) }
  }))
  return out
}

export const chunk = (arr, n) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n))
