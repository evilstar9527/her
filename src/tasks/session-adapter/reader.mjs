// Vendored from session-adapter/client/adapter.mjs via sync.sh
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import zlib from 'node:zlib'
import {execFileSync} from 'node:child_process'
const CLAUDE_DIR=path.join(process.env.HOME,'.claude')
const log=()=>{}
const clip = (s, n) => (s.length > n ? s.slice(0, n) + '…' : s)
// ---------------- zstd：Codex 把不活跃的 rollout 压成 .jsonl.zst ----------------
// Node ≥ 22.15 自带 zlib.zstdDecompressSync，没有就用 zstd 命令行；只给了开头一段也能解出已有的部分。
// 解压后最多 ZST_MAX（本机最大的一页约 80MB）：沙箱里的 AI 能往 sessions 里放个压缩炸弹，不能把沙箱外的 adapter 撑爆
const ZST_MAX = 512 << 20
function unzst(buf) {
  if (zlib.zstdDecompressSync) return zlib.zstdDecompressSync(buf, { maxOutputLength: ZST_MAX })
  try { return execFileSync('zstd', ['-dc'], { input: buf, maxBuffer: ZST_MAX, stdio: ['pipe', 'pipe', 'ignore'] }) } catch (e) { if (e.stdout?.length && e.code !== 'ENOBUFS') return e.stdout; throw e }
}
const zstFailed = new Set()
// 打开记录文件不跟软链接（见 Tail）
const openPlain = (f) => fs.openSync(f, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
// head：只解前这么多字节（压缩后的），读首行用
function readZst(f, head = 0) {
  try {
    const fd = openPlain(f)
    try {
      if (!head) return unzst(fs.readFileSync(fd))
      const b = Buffer.alloc(head)
      return unzst(b.subarray(0, fs.readSync(fd, b, 0, head, 0)))
    } finally { fs.closeSync(fd) }
  } catch (e) {
    if (!zstFailed.has(f)) { zstFailed.add(f); log('zstd: cannot read, skipped', f, e.message) }
    return null
  }
}
// 数据源名：记录文件的 basename（.zst 去掉后缀，和压缩前是同一个）
const srcName = (f) => path.basename(f).replace(/\.zst$/, '')
// 文件指纹：首行（最多前 4096 字节）的 sha1 前 16 位，文件被重写就会变；首行还没写完：null
function headFp(head) {
  const i = head.indexOf(0x0a)
  if (i < 0 && head.length < 4096) return null
  return crypto.createHash('sha1').update(head.subarray(0, i < 0 ? 4096 : Math.min(i, 4096))).digest('hex').slice(0, 16)
}

// 逐行追读一个不断增长的 jsonl 文件（.jsonl.zst 整个解压后读，偏移按解压后的算）
// 按字节切行：只解码完整的行（读到一半的中文不会变成 U+FFFD）；文件被替换（inode 变了）或变小就从头读，服务端按 uid 去重。
// 读不了（EPERM、刚被移走）不抛错，下次再试。off：读完的最后一整行的结尾（下一行起点），即服务端游标。
// 软链接、有别的硬链接的不读：沙箱里的 AI 能把本会话的记录换成指向别的（私有）会话的链接，让沙箱外的 adapter 读出来上传
class Tail {
  constructor(file) {
    Object.assign(this, { file, src: srcName(file), zst: file.endsWith('.zst'), pos: 0, off: 0, rest: Buffer.alloc(0), ino: null, fp: null, error: null, z: null })
  }
  #stat() {
    let st; try { st = fs.lstatSync(this.file) } catch { return null }
    if (!st.isFile() || st.nlink > 1) return null
    if (!this.zst) return { st, size: st.size }
    // 解压结果只在读的时候留着，读到底就放掉（.zst 不会再变，长时间运行的进程不常驻几百 MB）
    const key = `${st.ino}:${st.size}:${st.mtimeMs}`
    if (this.z?.key !== key) { const buf = readZst(this.file); this.z = { key, size: buf ? buf.length : -1, buf } }
    return this.z.size >= 0 && { st, size: this.z.size, z: true }
  }
  #slice(f, from, to) {
    if (f.z) { this.z.buf ??= readZst(this.file); if (!this.z.buf) throw new Error('zstd read failed'); return this.z.buf.subarray(from, to) }
    const fd = openPlain(this.file)
    try { const b = Buffer.alloc(to - from); return b.subarray(0, fs.readSync(fd, b, 0, b.length, from)) } finally { fs.closeSync(fd) }
  }
  #fp(f) { if (this.fp == null && f.size) try { this.fp = headFp(this.#slice(f, 0, Math.min(f.size, 4096))) } catch {} ; return this.fp }
  at() { return { src: this.src, off: this.off, fp: this.fp } }
  // 从服务端游标续读：指纹一致且没超出文件大小就跳到 off，否则从头读。读过的只往回退（中间的行再处理一遍，不跳过）
  seek(off, fp) {
    const f = this.#stat(), ok = !!f && !!fp && this.#fp(f) === fp && Number.isSafeInteger(off) && off >= 0 && off <= f.size
    this.pos = this.off = !ok ? 0 : this.ino === null ? off : Math.min(off, this.off)
    this.rest = Buffer.alloc(0)
  }
  // 新的整行：[{ e: 解析后的条目, off: 这一行结尾的偏移 }]
  lines() {
    const f = this.#stat()
    if (!f) return []
    if ((this.ino !== null && f.st.ino !== this.ino) || f.size < this.pos) { this.pos = this.off = 0; this.rest = Buffer.alloc(0); this.fp = null }
    this.ino = f.st.ino
    this.#fp(f)
    if (f.size <= this.pos) return []
    let buf
    try { buf = this.#slice(f, this.pos, f.size) } catch (e) {
      if (this.error !== e.message) log('tail read failed', this.file, e.message)
      this.error = e.message
      return []
    }
    this.error = null
    const base = this.pos - this.rest.length // data[0] 在文件里的偏移
    this.pos += buf.length
    const data = this.rest.length ? Buffer.concat([this.rest, buf]) : buf
    const end = data.lastIndexOf(0x0a)
    if (end < 0) { this.rest = Buffer.from(data); return [] }
    this.rest = Buffer.from(data.subarray(end + 1))
    this.off = base + end + 1
    const out = []
    for (let s = 0, nl; s <= end; s = nl + 1) {
      nl = data.indexOf(0x0a, s)
      if (nl > s) try { const e = JSON.parse(data.toString('utf8', s, nl)); if (e) out.push({ e, off: base + nl + 1 }) } catch {}
    }
    if (f.z) this.z.buf = null
    return out
  }
  read() { return this.lines().map((l) => l.e) }
  // 同一份内容换了文件（.jsonl 被压成 .jsonl.zst）：从读到的位置接着读
  moveTo(file) { const t = new Tail(file); Object.assign(t, { pos: this.off, off: this.off, fp: this.fp }); return t }
}
// 读一段：原始条目，和归一化后带 src/off 的事件（同一行产生的几条 off 相同）
function readTail(t, norm) {
  const ls = t.lines()
  return { raw: ls.map((l) => l.e), evts: ls.flatMap(({ e, off }) => norm(e).map((x) => ({ ...x, src: t.src, off }))) }
}
// welcome 里的服务端游标 → 从那里续读（没有这个文件的游标就从头）
const rewind = (t, cursors) => { const c = cursors?.[t.src]; t.seek(c?.off ?? 0, c?.fp) }
function toolSummary(name, input = {}) {
  const v = input.command || input.file_path || input.path || input.pattern || input.url || input.query || input.description || input.prompt
  return `${name}: ${clip(String(v ?? JSON.stringify(input)), 300)}`
}

// 工具详情：完整参数和输出，截断到 6000 字符，网页上可展开查看
const DETAIL_MAX = 6000
const big = (v) => clip(typeof v === 'string' ? v : JSON.stringify(v, null, 2), DETAIL_MAX)
const resultText = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => (x.type === 'text' ? x.text : `[${x.type}]`)).join('\n') : '')

// 网页消息经 channel 进 Claude 后，记录里是 <channel source="adapter" sender="…" inbox_id="…">\n正文\n</channel>（notify 的 meta 变成标签属性）
const chanTag = /<channel\b([^>]*)>([\s\S]*?)<\/channel>/
const chanId = (s) => (typeof s === 'string' && s.match(chanTag)?.[1].match(/\binbox_id="([^"]+)"/)?.[1]) || null
const flat = (s) => String(s || '').replace(/\s+/g, ' ').trim()

function claudeEvents(e) {
  const ts = Date.parse(e.timestamp) || Date.now()
  const out = []
  // 网页发来的消息（服务端已有 web-<id> 那条）：带 inbox_id 的作为回显上报（of），服务端只记下、不重复入库
  if (e.type === 'user' && e.origin?.kind === 'channel' && !e.isSidechain) {
    const c = e.message?.content, of = chanId(c)
    return of ? [{ uid: e.uuid, ts, role: 'user', kind: 'local', text: c.match(chanTag)[2].trim(), of }] : out
  }
  if (e.type === 'user' && !e.isSidechain && Array.isArray(e.message?.content)) {
    // 工具执行结果：挂到对应的工具调用上
    e.message.content.forEach((b, i) => {
      if (b.type !== 'tool_result') return
      // 编辑类工具带上 structuredPatch（含行号和上下文），网页据此画 diff；err 标记失败
      const r = e.toolUseResult && typeof e.toolUseResult === 'object' ? e.toolUseResult : {}
      const meta = { err: !!b.is_error, kind: r.type || null, patch: Array.isArray(r.structuredPatch) && r.structuredPatch.length ? r.structuredPatch : null }
      out.push({ uid: `${e.uuid}:r${i}`, ts, role: 'tool_result', ref: b.tool_use_id, text: big(resultText(b.content)), detail: clip(JSON.stringify(meta), 20000) })
    })
    if (out.length) return out
  }
  if (e.type === 'user' && !e.isMeta && !e.isSidechain) {
    if (e.origin?.kind === 'channel') return out // 网页发来的消息，服务端已有
    const c = e.message?.content
    let text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b) => b.type === 'text').map((b) => b.text).join('\n') : ''
    const imgs = Array.isArray(c) ? c.filter((b) => b.type === 'image').length : 0
    if (imgs) text = (text ? text + '\n' : '') + `[图片 ×${imgs}]`
    if (!text.trim() || /^<(local-command|system-reminder|task-notification)/.test(text.trim())) return out // Claude Code 自动注入的系统消息，不是人发的
    const cmd = text.match(/<command-name>(.*?)<\/command-name>/s)
    if (cmd) text = cmd[1] + ' ' + (text.match(/<command-args>(.*?)<\/command-args>/s)?.[1] || '')
    out.push({ uid: e.uuid, ts, role: 'user', kind: 'local', text: text.trim() })
  } else if (e.type === 'assistant' && !e.isSidechain) {
    ;(e.message?.content || []).forEach((b, i) => {
      if (b.type === 'text' && b.text.trim()) out.push({ uid: `${e.uuid}:${i}`, ts, role: 'assistant', text: b.text })
      else if (b.type === 'tool_use') out.push({ uid: `${e.uuid}:${i}`, ts, role: 'tool', ref: b.id, text: toolSummary(b.name, b.input), detail: b.name === 'AskUserQuestion' ? clip(JSON.stringify(b.input), 30000) : big(b.input) })
    })
  }
  return out
}

function findClaudeTranscript(sessionId, cwd) {
  // 工作模式：沙箱里读不到 ~/.claude/projects，读外层 adapter 抄出来的本会话记录
  if (process.env.SESSION_MIRROR) { const f = path.join(process.env.SESSION_MIRROR, sessionId + '.jsonl'); return fs.existsSync(f) ? f : null }
  const dir = path.join(CLAUDE_DIR, 'projects')
  // 先按目录直接找：工作模式下列不了 projects 目录
  if (cwd) { const f = path.join(dir, claudeProject(cwd), sessionId + '.jsonl'); if (fs.existsSync(f)) return f }
  let names = []; try { names = fs.readdirSync(dir) } catch {}
  for (const p of names) {
    const f = path.join(dir, p, sessionId + '.jsonl')
    if (fs.existsSync(f)) return f
  }
  return null
}

// ---------------- Codex 会话记录归一化 ----------------
const textOf = (content) => {
  const imgs = (content || []).filter((x) => /image/i.test(x.type || '')).length
  return [(content || []).map((x) => x.text || '').join('\n').trim(), imgs ? `[图片 ×${imgs}]` : ''].filter(Boolean).join('\n')
}

// echo(text, uid, ts)：这条用户消息是不是网页消息的回显，返回网页消息 id（事件标 of，服务端不重复入库）、true（不上报）或 falsy
function codexEvents(e, echo) {
  if (e.type !== 'event_msg' || e.payload?.type !== 'item_completed') return []
  const it = e.payload.item || {}
  const ts = Date.parse(e.timestamp) || Date.now()
  const base = { uid: it.id, ts }
  switch (it.type) {
    case 'UserMessage': {
      const text = textOf(it.content)
      const of = text && echo(text, it.id, ts)
      if (!text || of === true) return []
      return [{ ...base, role: 'user', kind: 'local', text, ...(of && { of }) }]
    }
    case 'AgentMessage': {
      const text = textOf(it.content)
      return text ? [{ ...base, role: 'assistant', kind: it.phase || '', text }] : []
    }
    case 'CommandExecution': {
      const cmd = String((it.command || []).at(-1) ?? '')
      const output = (it.aggregated_output || '') + (it.exit_code != null && it.exit_code !== 0 ? `\n[exit ${it.exit_code}]` : '')
      return [{ ...base, role: 'tool', text: 'shell: ' + clip(cmd, 300), detail: big(cmd), output: big(output) }]
    }
    case 'FileChange': {
      const diff = Object.entries(it.changes || {}).map(([f, c]) => `--- ${f} (${c.type})\n${c.unified_diff || ''}`).join('\n')
      return [{ ...base, role: 'tool', text: 'edit: ' + Object.keys(it.changes || {}).join(', '), detail: big(diff), output: big(it.stdout || it.stderr || '') }]
    }
    case 'McpToolCall': return [{ ...base, role: 'tool', text: `${it.server}.${it.tool}`, detail: big(it.arguments ?? {}), output: big(resultText(it.result?.content) || it.result || '') }]
    case 'Extension': return [{ ...base, role: 'tool', text: `${it.kind}: ${clip(String(it.query ?? ''), 200)}` }]
    default: return []
  }
}
const claudeProject = (dir) => dir.replace(/[^A-Za-z0-9]/g, '-') // Claude 按 cwd 命名项目目录
export {Tail, readTail, claudeEvents, codexEvents, findClaudeTranscript}
