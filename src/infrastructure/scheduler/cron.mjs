// 5 段 cron（分 时 日 月 周），按 Asia/Shanghai（固定 +08:00，没有夏令时）算：解析、下次运行时间、中文描述。纯函数，零依赖。
// 支持 * , - / 和英文缩写（JAN-DEC、SUN-SAT）；周 0 和 7 都是周日。日和周都限定时按标准 cron 取"或"（任一满足即可），有一个是 * 开头时取"与"。
import { TZ_OFFSET_MS } from '../config.mjs'

const MIN = 60000
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']
const DAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT']
const FIELDS = [
  { label: '分', min: 0, max: 59 },
  { label: '时', min: 0, max: 23 },
  { label: '日', min: 1, max: 31 },
  { label: '月', min: 1, max: 12, names: MONTHS, base: 1 },
  { label: '周', min: 0, max: 7, names: DAYS, base: 0 },
]

function value(s, f) {
  if (/^\d+$/.test(s)) return Number(s)
  const i = f.names?.indexOf(s.toUpperCase()) ?? -1
  if (i < 0) throw new Error(`「${s}」不是合法的${f.label}`)
  return i + f.base
}

function parseField(text, f) {
  const out = new Set()
  for (const item of text.split(',')) {
    const m = item.match(/^(\*|[A-Za-z0-9]+)(?:-([A-Za-z0-9]+))?(?:\/(\d+))?$/)
    if (!m) throw new Error(`「${item}」不是合法的${f.label}字段`)
    const step = m[3] ? Number(m[3]) : 1
    if (!(step >= 1)) throw new Error(`${f.label}字段的步长要 ≥ 1`)
    let lo, hi
    if (m[1] === '*') { if (m[2]) throw new Error(`「${item}」不是合法的${f.label}字段`); lo = f.min; hi = f.max }
    else { lo = value(m[1], f); hi = m[2] ? value(m[2], f) : m[3] ? f.max : lo }
    if (lo < f.min || hi > f.max || lo > hi) throw new Error(`${f.label}字段「${item}」超出范围 ${f.min}-${f.max}`)
    for (let v = lo; v <= hi; v += step) out.add(v)
  }
  return out
}

// → { expr, minute, hour, dom, month, dow（Set）, domStar, dowStar }；不合法抛错（中文说明）
export function parseCron(expr) {
  const parts = String(expr ?? '').trim().split(/\s+/).filter(Boolean)
  if (parts.length !== 5) throw new Error(`cron 要 5 段（分 时 日 月 周），收到「${String(expr ?? '').trim()}」`)
  const [minute, hour, dom, month, dow] = parts.map((p, i) => parseField(p, FIELDS[i]))
  if (dow.delete(7)) dow.add(0)
  return { expr: parts.join(' '), parts, minute, hour, dom, month, dow, domStar: parts[2].startsWith('*'), dowStar: parts[4].startsWith('*') }
}

const asCron = (c) => (typeof c === 'string' ? parseCron(c) : c)
function dayOk(c, month, day, wd) {
  if (!c.month.has(month)) return false
  if (c.domStar || c.dowStar) return c.dom.has(day) && c.dow.has(wd)
  return c.dom.has(day) || c.dow.has(wd)
}

// afterMs 之后（严格大于，分钟粒度）的第一次运行时刻（UTC 毫秒）；8 年内都没有（如 2 月 30 日）返回 null
export function nextRun(cron, afterMs) {
  const c = asCron(cron)
  const mins = [...c.minute].sort((a, b) => a - b)
  const hours = [...c.hour].sort((a, b) => a - b)
  let t = Math.floor((afterMs + TZ_OFFSET_MS) / MIN) * MIN + MIN // 平移到"本地时间当 UTC"来算
  for (let i = 0; i < 366 * 8; i++) {
    const d = new Date(t)
    const y = d.getUTCFullYear(), mo = d.getUTCMonth(), day = d.getUTCDate()
    if (dayOk(c, mo + 1, day, d.getUTCDay())) {
      const h0 = d.getUTCHours(), m0 = d.getUTCMinutes()
      for (const h of hours) {
        if (h < h0) continue
        for (const m of mins) if (h > h0 || m >= m0) return Date.UTC(y, mo, day, h, m) - TZ_OFFSET_MS
      }
    }
    t = Date.UTC(y, mo, day + 1)
  }
  return null
}

// fromMs 之后、到 toMs 为止（含）的运行时刻，最多 limit 个
export function runsBetween(cron, fromMs, toMs, limit = 100000) {
  const c = asCron(cron)
  const out = []
  for (let t = nextRun(c, fromMs); t != null && t <= toMs && out.length < limit; t = nextRun(c, t)) out.push(t)
  return out
}

// 相邻两次运行的最短间隔（分钟），看接下来 count 次；用来挡住"每分钟跑一次"之类烧钱的表达式
export function minGapMin(cron, fromMs = Date.now(), count = 50) {
  const c = asCron(cron)
  let prev = nextRun(c, fromMs), gap = Infinity
  for (let i = 0; i < count && prev != null; i++) {
    const n = nextRun(c, prev)
    if (n == null) break
    gap = Math.min(gap, (n - prev) / MIN)
    prev = n
  }
  return gap
}

const WD = ['日', '一', '二', '三', '四', '五', '六']
const pad = (n) => String(n).padStart(2, '0')
// 常见形式的中文描述（每天 09:00 / 工作日 09:00 / 每周五 17:00 / 每月 1 日 10:00 / 每小时第 5 分 / 每 2 小时…）；其余原样给出 cron
export function describeCron(expr) {
  let c
  try { c = asCron(expr) } catch { return `cron ${expr}` }
  const [mi, ho, dm, mo, dw] = c.parts
  const num = (s) => /^\d+$/.test(s)
  const rest = (...xs) => xs.every((x) => x === '*')
  if (num(mi) && num(ho)) {
    const hm = `${pad(+ho)}:${pad(+mi)}`
    if (rest(dm, mo)) {
      if (dw === '*') return `每天 ${hm}`
      const days = [...c.dow].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7)) // 周一在前
      if (days.join() === '1,2,3,4,5') return `工作日 ${hm}`
      if (days.join() === '6,0') return `周末 ${hm}`
      return `每周${days.map((d) => WD[d]).join('、')} ${hm}`
    }
    if (num(dm) && mo === '*' && dw === '*') return `每月 ${+dm} 日 ${hm}`
    if (num(dm) && num(mo) && dw === '*') return `每年 ${+mo} 月 ${+dm} 日 ${hm}`
  }
  if (num(mi) && ho === '*' && rest(dm, mo, dw)) return `每小时第 ${+mi} 分`
  let m
  if ((m = mi.match(/^\*\/(\d+)$/)) && rest(ho, dm, mo, dw)) return `每 ${m[1]} 分钟`
  if (num(mi) && (m = ho.match(/^\*\/(\d+)$/)) && rest(dm, mo, dw)) return `每 ${m[1]} 小时（第 ${+mi} 分）`
  return `cron ${c.expr}`
}
