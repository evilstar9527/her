// ~/brain 的读写约定（覆盖所有项目 + 个人事项，是唯一事实来源）：
//   {CORE.md, me.md, people.md, todo.md, preferences/, rubric/, journal/, inbox/, projects/<org>/<project>.md, infra/…}
// 这里对 projects/ 等子目录没有硬编码：读写都按相对路径，搜索递归遍历整棵树。
// 缺什么就降级；只有非 dry-run 才会写。正文只由人改，agent 只写 todo.md、journal/、inbox/、rubric 与 preferences 的默认版本，
// 以及 brain_prefer 当场写入的偏好条目（preferences/<topic>.md，见 preferences.mjs）。
import fs from 'node:fs'
import path from 'node:path'
import { BRAIN } from '../infrastructure/config.mjs'
import { readText, writeFileAtomic, redact, log, run, retry } from '../infrastructure/util.mjs'

export const BRAIN_ROOT = BRAIN
export const brainPath = (rel, root = BRAIN) => path.join(root, rel)
export const readBrain = (rel, root = BRAIN) => readText(brainPath(rel, root))

// ---------------- 写入闸门：brain 绝不写密钥值 ----------------
// 所有写 brain 的路径都走这里：先脱敏（命中就替换成占位符并记日志），再原子写，并记下写过哪些文件供 git 提交。
const written = new Set()
export function guardSecrets(text, where = '') {
  const out = redact(text)
  if (out !== String(text)) log(`⚠️ ${where} 里疑似有密钥值，已替换成占位符`)
  return out
}
export function writeBrain(file, content) {
  writeFileAtomic(file, guardSecrets(content, file))
  written.add(path.resolve(file))
  return file
}
export const takeWrites = () => { const w = [...written]; written.clear(); return w }

// 同一个 brain 的操作串行化（进程内）：brain_prefer/brain_forget 的"读-改-写-提交"、交接摘要、定时任务的提交都走这里，
// 免得并发的工具调用互相踩 git index、提交信息对不上内容
const queues = new Map()
export function serialize(key, fn) {
  const prev = queues.get(key) || Promise.resolve()
  const p = prev.then(() => fn())
  const tail = p.catch(() => {})
  queues.set(key, tail)
  tail.then(() => { if (queues.get(key) === tail) queues.delete(key) })
  return p
}
export const withBrainLock = (fn, root = BRAIN) => serialize(`brain:${path.resolve(root)}`, fn)

// 跨进程（brain MCP 进程、her tick、her chat 各自提交）撞上 .git/index.lock 时退避重试
export const isIndexLockError = (e) => /index\.lock/.test(String(e?.message || e))
async function git(absRoot, args, { tries = 5, delayMs = 200 } = {}) {
  return retry(() => run('git', ['-C', absRoot, ...args]), { tries, delayMs, shouldRetry: isIndexLockError })
}

// 非 dry-run 写完后提交（只提交 agent 写过的路径，人工改动不碰）；brain 不是 git 仓库就跳过
export function commitBrain(files, message, root = BRAIN, opts = {}) {
  const absRoot = path.resolve(root)
  return serialize(`git:${absRoot}`, async () => {
    const rels = [...new Set(files.map((f) => path.resolve(f)).filter((f) => f.startsWith(absRoot + path.sep) && fs.existsSync(f)).map((f) => path.relative(absRoot, f)))]
    if (!rels.length || !fs.existsSync(path.join(absRoot, '.git'))) return false
    await git(absRoot, ['add', '--', ...rels], opts)
    const { stdout } = await git(absRoot, ['diff', '--cached', '--name-only', '--', ...rels], opts)
    if (!stdout.trim()) return false
    await git(absRoot, ['commit', '-q', '--only', '-m', message, '--', ...rels], opts)
    return true
  })
}

// 防路径穿越：只接受落在 root 内的相对路径；拒绝隐藏路径（.git/ 等）；存在的文件再用 realpath 检查一次软链接
export function safeResolve(root, rel) {
  if (typeof rel !== 'string' || !rel.trim() || rel.includes('\0')) throw new Error('路径不能为空')
  const absRoot = path.resolve(root)
  const p = path.resolve(absRoot, rel.replace(/^~\/brain\/?/, ''))
  if (p !== absRoot && !p.startsWith(absRoot + path.sep)) throw new Error(`路径不在 brain 内：${rel}`)
  if (path.relative(absRoot, p).split(path.sep).some((seg) => seg.startsWith('.'))) throw new Error(`不允许访问隐藏路径：${rel}`)
  if (fs.existsSync(p)) {
    const real = fs.realpathSync(p)
    const realRoot = fs.realpathSync(absRoot)
    if (real !== realRoot && !real.startsWith(realRoot + path.sep)) throw new Error(`路径经软链接指向 brain 之外：${rel}`)
  }
  return p
}

// 用 body 替换 md 中 "## heading" 段（直到下一个同级或更高级标题）；没有则追加
export function replaceSection(md, heading, body) {
  const block = `## ${heading}\n\n${body.trim()}\n`
  const lines = md.split('\n')
  const start = lines.findIndex((l) => l.trim() === `## ${heading}`)
  if (start < 0) return `${md.trimEnd()}${md.trim() ? '\n\n' : ''}${block}`
  let end = lines.findIndex((l, i) => i > start && /^#{1,2}\s/.test(l))
  if (end < 0) end = lines.length
  const before = lines.slice(0, start).join('\n').trimEnd()
  const after = lines.slice(end).join('\n').trim()
  return `${before ? before + '\n\n' : ''}${block}${after ? '\n' + after + '\n' : ''}`
}

// 取出 "## heading" 段的正文（没有返回 ''）
export function getSection(md, heading) {
  const lines = String(md).split('\n')
  const start = lines.findIndex((l) => l.trim() === `## ${heading}`)
  if (start < 0) return ''
  let end = lines.findIndex((l, i) => i > start && /^#{1,2}\s/.test(l))
  if (end < 0) end = lines.length
  return lines.slice(start + 1, end).join('\n').trim()
}

// 段内的 #/## 标题降成 ###，免得把 journal 的段结构切乱
export const demoteHeadings = (md) => md.replace(/^#{1,2}(?=\s)/gm, '###')

export function upsertJournal(date, heading, body, root = BRAIN) {
  const file = brainPath(`journal/${date}.md`, root)
  const old = readText(file) || `# ${date}\n`
  return writeBrain(file, replaceSection(old, heading, demoteHeadings(body)))
}

const INBOX_HEAD = (date) => `# Inbox ${date}\n\n> 候选更新，人工审阅后再合入 brain 正文。\n`
// MCP brain_remember 用：追加
export function appendInbox(date, text, root = BRAIN) {
  const file = brainPath(`inbox/${date}.md`, root)
  const old = readText(file) || INBOX_HEAD(date)
  return writeBrain(file, `${old.trimEnd()}\n\n${text.trim()}\n`)
}
// distill 用：按段替换（同一窗口失败重试不会重复追加）
export function upsertInbox(date, heading, body, root = BRAIN) {
  const file = brainPath(`inbox/${date}.md`, root)
  const old = readText(file) || INBOX_HEAD(date)
  return writeBrain(file, replaceSection(old, heading, demoteHeadings(body)))
}

// 读 rubric；不存在时返回默认值，非 dry-run 时顺手写入默认版本方便用户改
export function rubric(name, fallback, { write = false, root = BRAIN } = {}) {
  const file = brainPath(`rubric/${name}`, root)
  const text = readText(file)
  if (text.trim()) return text
  if (write) writeBrain(file, fallback.trim() + '\n')
  return fallback
}

// 读偏好 preferences/<name>；不存在时返回默认值，非 dry-run 时写入默认版本（与 rubric() 同模式）。
// 兼容旧路径：新文件不存在而旧文件（如 rubric/daily-report-style.md）存在时读旧的，也不再写默认版本。
export const LEGACY_PREFS = { 'daily-report.md': 'rubric/daily-report-style.md' }
export function preference(name, fallback, { write = false, root = BRAIN } = {}) {
  const text = readText(brainPath(`preferences/${name}`, root))
  if (text.trim()) return text
  const legacy = LEGACY_PREFS[name] && readText(brainPath(LEGACY_PREFS[name], root))
  if (legacy?.trim()) return legacy
  if (write) writeBrain(brainPath(`preferences/${name}`, root), fallback.trim() + '\n')
  return fallback
}

// 跨场景通用偏好（preferences/general.md），各任务 prompt 都附上；没有就返回 ''。
// 超长时保留开头（标题/说明）和结尾：brain_prefer 新写的条目追加在末尾，优先级最高，不能先被截掉
export function generalPreferences({ root = BRAIN, max = 3000 } = {}) {
  const text = readBrain('preferences/general.md', root).trim()
  return text ? `### 通用偏好（brain/preferences/general.md）\n${keepEnds(text, max)}` : ''
}

// 任务 prompt 的偏好段：通用偏好在前、场景偏好在后，并写明优先级（场景 > 通用；同一文件内靠后的 > 靠前的）
export const PREF_RULE = '严格遵守下面的偏好；场景偏好优先于通用偏好，同一文件内靠后的条目优先于前面与之冲突的条目'
export function prefsBlock(heading, name, scenario, general = '') {
  return `## ${heading}（${PREF_RULE}）\n${general ? `${general.trim()}\n\n` : ''}### 场景偏好（brain/preferences/${name}）\n${String(scenario).trim()}\n`
}
export function keepEnds(s, max, head = Math.floor(max / 5)) {
  s = String(s ?? '')
  if (s.length <= max) return s
  return `${s.slice(0, head)}\n…（中间省略）…\n${s.slice(-(max - head))}`
}

// 往 journal 某个 "## heading" 段末尾追加一个 "### title" 小节（不替换已有内容）；同名小节已存在则不重复追加
export function appendJournalSubsection(date, heading, title, body, root = BRAIN) {
  const file = brainPath(`journal/${date}.md`, root)
  const old = readText(file) || `# ${date}\n`
  const sec = getSection(old, heading)
  if (sec.split('\n').some((l) => l.trim() === title.trim())) return file
  const block = `${title.trim()}\n\n${String(body).trim().replace(/^#{1,3}(?=\s)/gm, '####')}` // 正文里的标题降到 ####，免得切乱小节
  return writeBrain(file, replaceSection(old, heading, sec ? `${sec}\n\n${block}` : block))
}

// ---------------- 搜索（MCP brain_search 和 distill 共用） ----------------
const TEXT_EXT = /\.(md|markdown|txt|ya?ml|json|csv)$/i
export function listFiles(root = BRAIN) {
  const out = []
  const walk = (dir) => {
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue
      const p = path.join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.isFile() && TEXT_EXT.test(e.name)) out.push(p)
    }
  }
  walk(root)
  return out
}

const CJK = /[㐀-鿿]/
// 查询拆词：空白/标点分隔；连续中文长词额外拆成二元组作为弱匹配（"飞书机器人" → 飞书/书机/机器/器人）
export function terms(query) {
  const words = [...new Set(String(query).toLowerCase().split(/[\s,，。;；、:：|/()（）"'“”]+/).filter((w) => w.length >= 2 || CJK.test(w)))]
  const weak = new Set()
  for (const w of words) if (CJK.test(w) && w.length >= 4) for (let i = 0; i < w.length - 1; i++) { const b = w.slice(i, i + 2); if (CJK.test(b)) weak.add(b) }
  return { strong: words, weak: [...weak].filter((b) => !words.includes(b)) }
}

// 打分：命中的不同词数 ×100 + 命中次数 ×3 + 弱匹配；journal/<日期>.md 按新旧加分（今天 +50，每旧一天 −5，十天后不加），
// 只在命中程度接近时把最近的排前面（少命中一个词就是 −100，盖不过）。inbox/ 默认不搜（待人工确认的候选，不是事实），includeInbox 才带上
export const journalBoost = (rel, now = Date.now()) => {
  const d = rel.match(/^journal\/(\d{4}-\d{2}-\d{2})\.md$/)?.[1]
  if (!d) return 0
  const age = Math.floor((now - Date.parse(`${d}T00:00:00+08:00`)) / 86400000)
  return age < 0 ? 50 : Math.max(0, 50 - age * 5)
}
export function search(query, { root = BRAIN, limit = 10, context = 1, maxMatches = 5, includeInbox = false, now = Date.now() } = {}) {
  const { strong, weak } = terms(query)
  if (!strong.length) return []
  const results = []
  const inbox = path.join(path.resolve(root), 'inbox') + path.sep
  for (const file of listFiles(root)) {
    if (!includeInbox && path.resolve(file).startsWith(inbox)) continue
    let text
    try { if (fs.statSync(file).size > 1_000_000) continue; text = fs.readFileSync(file, 'utf8') } catch { continue }
    const lines = text.split('\n')
    const lower = lines.map((l) => l.toLowerCase())
    const rel = path.relative(root, file)
    const relLower = rel.toLowerCase()
    const matched = new Set()
    let hits = 0
    let weakHits = 0
    const matchLines = []
    lower.forEach((l, i) => {
      const s = strong.filter((t) => l.includes(t))
      const w = s.length ? [] : weak.filter((t) => l.includes(t))
      if (!s.length && w.length < 2) return
      s.forEach((t) => matched.add(t))
      hits += s.length
      weakHits += w.length
      matchLines.push(i)
    })
    strong.forEach((t) => { if (relLower.includes(t)) { matched.add(t); hits += 2 } })
    if (!hits && !weakHits) continue
    const score = matched.size * 100 + hits * 3 + weakHits + journalBoost(rel, now)
    const matches = matchLines.slice(0, maxMatches).map((i) => ({
      line: i + 1,
      text: lines.slice(Math.max(0, i - context), i + context + 1).join('\n'),
    }))
    results.push({ path: rel, score, hits: hits + weakHits, matchedTerms: [...matched], matches })
  }
  return results.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path)).slice(0, limit)
}
