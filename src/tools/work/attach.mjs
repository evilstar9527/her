// 附件：her chat 起的 claude 用 `her attach <path>` 把文件发到当前话题，或把文件写进 $HER_CHAT_OUTBOX（运行结束后由 her chat 统一发）。
// 已发送清单记在 outbox 的 .sent.json 里，两条路径不会重复发同一个文件。
import fs from 'node:fs'
import path from 'node:path'
import { readJSON, writeFileAtomic } from '../../infrastructure/util.mjs'
import { MAX_ATTACH_BYTES } from '../feishu/feishu.mjs'

export const SENT_FILE = '.sent.json'
const real = (f) => { try { return fs.realpathSync(f) } catch { return path.resolve(f) } }

// outbox 本身必须是真实目录（不是符号链接）：claude 或它起的后台进程可能把 $HER_CHAT_OUTBOX 换成指向 ~/.ssh 之类的链接。返回真实路径或 null
export function outboxRoot(outbox) {
  if (!outbox) return null
  try {
    const st = fs.lstatSync(outbox)
    return st.isDirectory() && !st.isSymbolicLink() ? fs.realpathSync(outbox) : null
  } catch { return null }
}
const inside = (root, p) => p.startsWith(root + path.sep)

// 飞书私聊会话里的 MCP 服务器（mail 的草稿、brain 的 schedule_create）给守护进程留事件：往 $HER_CHAT_OUTBOX/<点文件> 追加一行 JSON。
// 点文件不会被当附件发；outbox 不是普通目录（被换成链接等）或不在飞书会话里（没有 HER_CHAT_OUTBOX）时不写，返回 false
export function appendOutboxEvent(name, ev, env = process.env) {
  const dir = env.HER_CHAT_OUTBOX
  if (!dir || !String(name).startsWith('.')) return false
  try {
    const st = fs.lstatSync(dir)
    if (!st.isDirectory() || st.isSymbolicLink()) return false
    fs.appendFileSync(path.join(dir, name), JSON.stringify({ ...ev, at: Date.now() }) + '\n', { mode: 0o600 })
    return true
  } catch { return false }
}

export const sentList = (outbox) => (outboxRoot(outbox) ? readJSON(path.join(outbox, SENT_FILE), []) : [])
export function markSent(outbox, file) {
  if (!outboxRoot(outbox)) return
  const list = sentList(outbox)
  const p = real(file)
  if (!list.includes(p)) writeFileAtomic(path.join(outbox, SENT_FILE), JSON.stringify([...list, p], null, 2) + '\n')
}

// outbox 里还没发过的文件（递归，跳过点文件、符号链接、多链接数的硬链接、真实路径跑到 outbox 外的），按路径排序。
// 返回的路径以传入的 outbox 开头；真正读取时 readOutboxFile 会再校验一次
export function pendingOutbox(outbox) {
  const root = outboxRoot(outbox)
  if (!root) return []
  const sent = new Set(sentList(outbox))
  const out = []
  const walk = (dir) => {
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue
      const p = path.join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.isFile()) {
        let rp, st
        try { rp = fs.realpathSync(p); st = fs.lstatSync(p) } catch { continue }
        if (inside(root, rp) && st.nlink === 1 && !sent.has(rp)) out.push(path.join(outbox, path.relative(root, p)))
      }
    }
  }
  walk(root)
  return out.sort()
}

// 读 outbox 里的一个文件：O_NOFOLLOW 打开，校验打开的就是 outbox 里那个普通文件（真实路径在 outbox 内、inode 一致、只有一个链接），
// 从同一个 fd 读出内容——检查和读取针对同一个文件，中途被换成链接也读不到外面。返回 Buffer；不合格抛错
export function readOutboxFile(outbox, file, { maxBytes = MAX_ATTACH_BYTES } = {}) {
  const root = outboxRoot(outbox)
  if (!root) throw new Error('outbox 不是普通目录')
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  try {
    const st = fs.fstatSync(fd)
    if (!st.isFile()) throw new Error('不是普通文件')
    if (st.nlink !== 1) throw new Error('是硬链接')
    const rp = fs.realpathSync(file)
    const now = fs.statSync(rp)
    if (!inside(root, rp) || now.ino !== st.ino || now.dev !== st.dev) throw new Error('不在 outbox 里')
    if (st.size === 0) throw new Error('空文件')
    if (st.size > maxBytes) throw new Error('超过 30MB')
    return fs.readFileSync(fd)
  } finally { fs.closeSync(fd) }
}

export function parseAttachArgs(argv) {
  const o = { file: null, name: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--name') o.name = argv[++i]
    else if (a.startsWith('--name=')) o.name = a.slice(7)
    else if (!o.file) o.file = a
    else throw new Error(`her attach 多余的参数：${a}`)
  }
  if (!o.file) throw new Error('用法：her attach <path> [--name <显示名>]')
  if (o.name === undefined || o.name === '') throw new Error('--name 需要一个显示名')
  return o
}

// her attach：只在飞书会话里可用（her chat 起 claude 时设置 HER_CHAT_REPLY_TO = 话题里要回复的用户消息）。
// HER_CHAT_NO_SEND=1（her chat --no-send 调试）时只打印不发。返回退出码
export async function attachCommand(argv, { env = process.env, sendFn, out = (s) => process.stdout.write(s + '\n'), err = (s) => process.stderr.write(s + '\n') } = {}) {
  let o
  try { o = parseAttachArgs(argv) } catch (e) { err(e.message); return 2 }
  const replyTo = env.HER_CHAT_REPLY_TO
  if (!replyTo) { err('her attach 只能在飞书私聊会话里用（缺少环境变量 HER_CHAT_REPLY_TO）'); return 1 }
  const file = path.resolve(o.file)
  let st
  try { st = fs.statSync(file) } catch { err(`文件不存在：${o.file}`); return 1 }
  if (!st.isFile()) { err(`不是文件：${o.file}`); return 1 }
  if (st.size === 0) { err(`空文件不能发送：${o.file}`); return 1 }
  if (st.size > MAX_ATTACH_BYTES) { err(`文件 ${(st.size / 1048576).toFixed(1)}MB，超过飞书附件上限 30MB：${o.file}`); return 1 }
  const name = o.name || path.basename(file)
  if (env.HER_CHAT_NO_SEND === '1') out(JSON.stringify({ action: 'attach', message_id: replyTo, file, name }))
  else {
    try {
      const send = sendFn || (await import('../feishu/feishu.mjs')).sendAttachment
      await send(replyTo, file, { name })
    } catch (e) { err(`发送失败：${e.message}`); return 1 }
    out(`已发到当前话题：${name}`)
  }
  markSent(env.HER_CHAT_OUTBOX, file)
  return 0
}

// 守护进程读 appendOutboxEvent 写的事件：只取这次运行新增的完整行（cur[counter] 记已读行数）；还没有 / 空 / 被换成链接都返回 []
export function readOutboxEvents(cur, name, counter) {
  let text
  try { text = readOutboxFile(cur.outbox, path.join(cur.outbox, name), { maxBytes: 1 << 20 }).toString('utf8') } catch { return [] }
  const lines = text.slice(0, text.lastIndexOf('\n') + 1).split('\n').filter(Boolean)
  const fresh = lines.slice(cur[counter] || 0)
  cur[counter] = lines.length
  return fresh.map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
}
