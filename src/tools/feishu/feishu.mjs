// 飞书：发（机器人身份，tenant_access_token 私信卡片）＋ 读（lark-cli，用户身份）。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { config, STATE_DIR } from '../../infrastructure/config.mjs'
import * as secrets from '../../infrastructure/secrets.mjs'
import { fetchJSON, run, readJSON, writeFileAtomic, registerSecret, redact, clip, oneLine, log } from '../../infrastructure/util.mjs'

const F = config.feishu
export const TOKEN_CACHE = path.join(STATE_DIR, 'feishu-token.json')
const REFRESH_BEFORE_MS = 10 * 60 * 1000

// ---------------- tenant_access_token ----------------
export async function tenantToken({ force = false, appId = F.appId } = {}) {
  if (appId !== F.appId && !/^cli_[a-zA-Z0-9]+$/.test(appId)) throw Error('无效的飞书应用 ID')
  const cache = appId === F.appId ? TOKEN_CACHE : path.join(STATE_DIR, 'feishu-token-' + appId + '.json')
  const cached = readJSON(cache, null)
  if (!force && cached?.appId === appId && cached.expiresAt - Date.now() > REFRESH_BEFORE_MS) {
    registerSecret(cached.token)
    return cached.token
  }
  const secret = await secrets.get('feishu', appId)
  if (!secret) throw new Error(`钥匙串里没有飞书 app secret：her secret set feishu ${appId}`)
  const { json, text } = await fetchJSON(`${F.base}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: 'POST', body: { app_id: appId, app_secret: secret },
  })
  if (!json || json.code !== 0) throw new Error(`换取 tenant_access_token 失败：${json?.msg || text}`)
  registerSecret(json.tenant_access_token)
  writeFileAtomic(cache, JSON.stringify({ appId, token: json.tenant_access_token, expiresAt: Date.now() + json.expire * 1000 }), 0o600)
  return json.tenant_access_token
}

export function tokenStatus() {
  const c = readJSON(TOKEN_CACHE, null)
  if (!c) return '无缓存（首次发送时换取）'
  const min = Math.round((c.expiresAt - Date.now()) / 60000)
  return min > 0 ? `缓存有效，还剩 ${min} 分钟` : '缓存已过期（下次发送自动刷新）'
}

// ---------------- 卡片 ----------------
// 卡片会被 JSON.stringify 成 content 字符串，按转义后的字节数算（换行、引号会变成两个字节）
const bytes = (s) => Buffer.byteLength(JSON.stringify(s), 'utf8') - 2

// 按行切分 markdown，每段不超过 maxBytes；尽量在标题处断开；超长单行硬截断
export function splitMarkdown(md, maxBytes = F.cardMaxBytes) {
  const chunks = []
  let cur = []
  let size = 0
  const flush = () => { if (cur.join('\n').trim()) chunks.push(cur.join('\n').trim()); cur = []; size = 0 }
  for (let line of String(md).split('\n')) {
    while (bytes(line) > maxBytes - 4) line = line.slice(0, Math.floor(line.length * 0.9)) + '…'
    const isHeading = /^#{1,4}\s/.test(line)
    if (size + bytes(line) + 2 > maxBytes || (isHeading && size > maxBytes * 0.6)) flush()
    cur.push(line)
    size += bytes(line) + 2 // 换行转义后是 \\n 两个字节
  }
  flush()
  return chunks.length ? chunks : ['（空）']
}

// update_multi：卡片可以被 PATCH 原地更新（her chat 的会话卡片要用；JSON 2.0 卡片只支持共享卡片，显式写上）
// icon：头部小图（Companion 头像的 image_key，见 tools/feishu/portrait.mjs）
export function buildCard(title, md, template = 'blue', { icon = null } = {}) {
  const header = { title: { tag: 'plain_text', content: title }, template }
  if (icon) header.icon = { tag: 'custom_icon', img_key: icon }
  return {
    schema: '2.0',
    config: { update_multi: true },
    header,
    body: { elements: [{ tag: 'markdown', content: md }] },
  }
}
// Companion 的一句话（companion_note）：卡片首行，灰字
export const noteLine = (note) => `<font color='grey'>${String(note).replace(/[<>]/g, '')}</font>`
export const cardBytes = (card) => Buffer.byteLength(JSON.stringify(JSON.stringify(card)), 'utf8') // content 字段转义后的大小

// 返回要发出的卡片列表（纯函数，方便测试和 dry-run）；发出去之前最后脱敏一次
// note：只放在第一张卡片的首行
export function cardsFor(title, md, template, { icon = null, note = '' } = {}) {
  const parts = splitMarkdown(redact(md))
  if (note) parts[0] = `${noteLine(redact(note))}\n\n${parts[0]}`
  return parts.map((p, i) => buildCard(parts.length > 1 ? `${title}（${i + 1}/${parts.length}）` : title, p, template, { icon }))
}

// 飞书开放平台明确返回 code != 0 的错误（请求被拒、消息肯定没建出来）；超时、网络错误不是这个类型
export class FeishuApiError extends Error {
  constructor(message, code) { super(message); this.feishuCode = code }
}

// 带头像的卡片被飞书明确拒绝（image_key 失效、头像不支持等）：去掉头像重发一次，本进程 1 小时内不再带头像；
// 去掉头像就成功 = 确认是头像的问题，通知 onIconRejected（tools/feishu/portrait.mjs 据此让磁盘缓存作废并冷却 1 小时，tick 的新进程也看得到）。
// 超时 / 网络错误不重发：服务端可能已经收到，换了内容 uuid 就变了，1 小时去重会失效、可能重复私信。
// fn(card, variant)：variant 是 '' 或 'noicon'，调用方据此从"原卡片 + variant"算 uuid（同一张卡片的重试 uuid 稳定）
let iconBrokenUntil = 0
let onIconRejected = null
export const setIconRejectedHandler = (fn) => { onIconRejected = fn }
export const iconUsable = () => Date.now() >= iconBrokenUntil
const stripIcon = (card) => { const c = { ...card, header: { ...card.header } }; delete c.header.icon; return c }
export async function withIconFallback(card, fn) {
  const key = card?.header?.icon?.img_key
  if (!key) return fn(card, '')
  if (!iconUsable()) return fn(stripIcon(card), 'noicon')
  try { return await fn(card, '') } catch (e) {
    if (!(e instanceof FeishuApiError) || TOKEN_INVALID.includes(e.feishuCode)) throw e
    const prev = iconBrokenUntil
    iconBrokenUntil = Date.now() + 3600000
    log(`带头像的卡片被拒，去掉头像重试：${e.message}`)
    let r
    try { r = await fn(stripIcon(card), 'noicon') } catch (e2) { iconBrokenUntil = prev; throw e2 } // 去掉头像也失败：不是头像的问题
    try { onIconRejected?.(key) } catch (e3) { log(`头像作废处理失败：${e3.message}`) }
    return r
  }
}

// 飞书按 uuid 对 1 小时内的重复请求去重：超时重试、任务失败后重跑都不会重复私信
export const cardUuid = (card, receiveId) => crypto.createHash('sha1').update(`${receiveId}\n${JSON.stringify(card)}`).digest('hex').slice(0, 40)

// 机器人身份调开放平台：token 失效时强制刷新重试一次；code != 0 抛错
const TOKEN_INVALID = [99991663, 99991661, 99991668]
export async function botApi(method, apiPath, body, appId) {
  let token = await tenantToken({ appId })
  const call = () => fetchJSON(`${F.base}${apiPath}`, { method, headers: { Authorization: `Bearer ${token}` }, body })
  let { json, text } = await call()
  if (json && TOKEN_INVALID.includes(json.code)) { token = await tenantToken({ force: true, appId }); ({ json, text } = await call()) }
  if (!json) throw new Error(`飞书 ${method} ${apiPath.split('?')[0]} 失败：${text}`)
  if (json.code !== 0) throw new FeishuApiError(`飞书 ${method} ${apiPath.split('?')[0]} 失败：${json.code} ${json.msg}`, json.code)
  return json.data || {}
}

// uuidSalt：内容可能重复、但每次都该送达的卡片（如回复失败后的兜底私信）传一个区分值，避免被 1 小时去重吞掉
// icon：头部头像 image_key；note：Companion 的一句话（第一张卡片首行）
export async function sendCard(title, md, { template = 'blue', receiveId = F.userOpenId, uuidSalt = '', icon = null, note = '' } = {}) {
  const ids = []
  const base = uuidSalt ? `${receiveId}\n${uuidSalt}` : receiveId
  for (const c of cardsFor(title, md, template, { icon, note })) {
    // uuid 按原卡片（含头像）算：超时后重跑同一张卡片 uuid 不变，飞书去重；去掉头像的那次另加 noicon
    const data = await withIconFallback(c, (card, variant) => botApi('POST', '/open-apis/im/v1/messages?receive_id_type=open_id', {
      receive_id: receiveId, msg_type: 'interactive', content: JSON.stringify(card), uuid: cardUuid(c, variant ? `${base}\n${variant}` : base),
    }))
    ids.push(data.message_id)
  }
  return ids
}

// 回复某条消息（卡片，超长分段，每段都回复到原消息）；inThread：以话题形式回复（创建/延续话题线程）
export async function replyCard(messageId, title, md, { template = 'blue', inThread = false, icon = null } = {}) {
  const ids = []
  for (const card of cardsFor(title, md, template, { icon })) ids.push((await replyMessage(messageId, 'interactive', card, { inThread })).message_id)
  return ids
}

// 回复一条任意类型的消息，返回飞书的消息对象（message_id、root_id、parent_id、thread_id…）
export function replyMessage(messageId, msgType, content, { inThread = false, uuid } = {}) {
  const send = (c, variant = '') => {
    const body = { msg_type: msgType, content: JSON.stringify(c), uuid: uuid || cardUuid(content, `${messageId}\n${msgType}${variant ? `\n${variant}` : ''}`) }
    if (inThread) body.reply_in_thread = true
    return botApi('POST', `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reply`, body)
  }
  return msgType === 'interactive' ? withIconFallback(content, send) : send(content)
}

// 原地更新机器人发的卡片（卡片需 update_multi；14 天内、content ≤ 30KB）
export async function patchCard(messageId, card) {
  await withIconFallback(card, (c) => botApi('PATCH', `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`, { content: JSON.stringify(c) }))
}

// ---------------- 附件（上传后以消息回复） ----------------
export const MAX_ATTACH_BYTES = 30 * 1024 * 1024
const IMAGE_MAX_BYTES = 10 * 1024 * 1024 // 图片接口上限 10MB，更大的图片按文件发
const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'])
const FILE_TYPES = { pdf: 'pdf', doc: 'doc', docx: 'doc', xls: 'xls', xlsx: 'xls', ppt: 'ppt', pptx: 'ppt' } // 其余（含 mp4/opus）按 stream 发普通文件
const extOf = (name) => path.extname(String(name)).slice(1).toLowerCase()
// 纯函数：这个文件怎么发。{ kind: 'image' } | { kind: 'file', fileType }
export function attachmentKind(name, size) {
  if (IMAGE_EXT.has(extOf(name)) && size <= IMAGE_MAX_BYTES) return { kind: 'image' }
  return { kind: 'file', fileType: FILE_TYPES[extOf(name)] || 'stream' }
}

// multipart 上传（tenant token；token 失效时刷新重试一次）
async function botUpload(apiPath, fields, fileField, buf, name, appId) {
  const call = async (token) => {
    const form = new FormData()
    for (const [k, v] of Object.entries(fields)) form.append(k, v)
    form.append(fileField, new Blob([buf]), name)
    const res = await fetch(`${F.base}${apiPath}`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form, signal: AbortSignal.timeout(120000) })
    const text = await res.text()
    try { return JSON.parse(text) } catch { return { code: -1, msg: `HTTP ${res.status} ${clip(redact(text), 200)}` } }
  }
  let json = await call(await tenantToken({ appId }))
  if (TOKEN_INVALID.includes(json.code)) json = await call(await tenantToken({ force: true, appId }))
  if (json.code !== 0) throw new FeishuApiError(`飞书上传 ${apiPath} 失败：${json.code} ${json.msg}`, json.code)
  return json.data || {}
}
export const uploadImage = async (buf, name) => (await botUpload('/open-apis/im/v1/images', { image_type: 'message' }, 'image', buf, name)).image_key
// durationMs：音视频时长（语音消息必须带，否则飞书显示 0 秒）
export const uploadFile = async (buf, name, fileType = 'stream', durationMs = null, appId) =>
  (await botUpload('/open-apis/im/v1/files', { file_type: fileType, file_name: name, ...(durationMs > 0 ? { duration: String(Math.round(durationMs)) } : {}) }, 'file', buf, name, appId)).file_key

// 语音消息（opus）：私信给 receiveId，或回复 replyTo（inThread：发在它的话题里）。uuid = 目标 + 音频内容的 sha1：同一段音频重试不重复发
export const audioUuid = (target, buf, salt = '') => crypto.createHash('sha1').update(`${target}\n${salt}\naudio\n${crypto.createHash('sha1').update(buf).digest('hex')}`).digest('hex').slice(0, 40)
export async function sendAudio(buf, durationMs, { receiveId = F.userOpenId, replyTo = null, inThread = false, uuidSalt = '' } = {}) {
  if (!buf?.length) throw new Error('空音频不能发送')
  const uuid = audioUuid(replyTo || receiveId, buf, uuidSalt)
  const content = { file_key: await uploadFile(buf, 'companion.opus', 'opus', durationMs) }
  if (replyTo) return replyMessage(replyTo, 'audio', content, { inThread, uuid })
  return botApi('POST', '/open-apis/im/v1/messages?receive_id_type=open_id', { receive_id: receiveId, msg_type: 'audio', content: JSON.stringify(content), uuid })
}

// 出站附件也过 redact：文件名一律脱敏；文本文件（UTF-8 可解码、不含 NUL）的内容脱敏后再发，二进制原样。
// 纯函数，返回 { buf, name, redacted }
const BINARY_EXT = new Set([...IMAGE_EXT, 'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'zip', 'gz', 'tgz', 'mp4', 'mov', 'mp3', 'opus', 'wav'])
export function prepareAttachment(buf, name) {
  const safeName = redact(name)
  if (BINARY_EXT.has(extOf(name)) || buf.includes(0)) return { buf, name: safeName, redacted: false }
  let text
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buf) } catch { return { buf, name: safeName, redacted: false } }
  const clean = redact(text)
  return clean === text ? { buf, name: safeName, redacted: false } : { buf: Buffer.from(clean, 'utf8'), name: safeName, redacted: true }
}

// 把本地文件作为附件回复到某条消息（默认发到它所在的话题里）；返回飞书消息对象。
// buf：调用方已经读好的内容（her chat 从 outbox 安全读出的），给了就不再按路径读
export async function sendAttachment(messageId, file, { name = path.basename(file), inThread = true, buf: given = null } = {}) {
  let raw = given
  if (!raw) {
    const st = fs.statSync(file)
    if (!st.isFile()) throw new Error(`不是文件：${file}`)
    if (st.size > MAX_ATTACH_BYTES) throw new Error(`文件 ${(st.size / 1048576).toFixed(1)}MB，超过飞书附件上限 30MB：${file}`)
    raw = fs.readFileSync(file)
  }
  if (raw.length === 0) throw new Error(`空文件不能发送：${file}`)
  if (raw.length > MAX_ATTACH_BYTES) throw new Error(`文件 ${(raw.length / 1048576).toFixed(1)}MB，超过飞书附件上限 30MB：${file}`)
  const p = prepareAttachment(raw, name)
  const buf = p.buf
  name = p.name
  const how = attachmentKind(name, buf.length)
  const hash = crypto.createHash('sha1').update(buf).digest('hex')
  const uuid = crypto.createHash('sha1').update(`${messageId}\n${name}\n${hash}`).digest('hex').slice(0, 40) // 同一文件重试不重复发
  if (how.kind === 'image') return replyMessage(messageId, 'image', { image_key: await uploadImage(buf, name) }, { inThread, uuid })
  return replyMessage(messageId, 'file', { file_key: await uploadFile(buf, name, how.fileType) }, { inThread, uuid })
}

// 表情回应：返回 reaction_id（删除时要用）
export async function addReaction(messageId, emoji) {
  const data = await botApi('POST', `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions`, { reaction_type: { emoji_type: emoji } })
  return data.reaction_id || null
}
export async function deleteReaction(messageId, reactionId) {
  await botApi('DELETE', `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions/${encodeURIComponent(reactionId)}`)
}

// ---------------- lark-cli（用户身份读） ----------------
export class LarkAuthError extends Error {
  constructor(detail) {
    super(`飞书用户登录失效，请在终端运行 \`lark-cli auth login\` 重新登录（${clip(detail, 200)}）`)
    this.code = 'LARK_AUTH'
  }
}
const AUTH_RE = /re-?login|auth(orization)?\s*(expired|required|failed)|not logged in|token (expired|invalid)|invalid token|unauthori[sz]ed|99991663|99991677|99991668|20005|refresh[_ ]token/i
export const isAuthError = (s) => AUTH_RE.test(String(s))

import {split,request as callService} from '../../infrastructure/wire.mjs'
export async function lark(args, { timeout = 180000, signal } = {}) {
  if(split)return callService('execution','lark',[args,timeout],{ms:timeout+2000,signal})
  let stdout
  try {
    ({ stdout } = await run(F.larkCli, args, { timeout, signal }))
  } catch (e) {
    const detail = `${e.stderr || ''} ${e.stdout || ''} ${e.message}`
    if (isAuthError(detail)) {
      const error=new LarkAuthError(oneLine(redact(detail)))
      error.exitCode=e.code
      throw error
    }
    throw e
  }
  let j
  try { j = JSON.parse(stdout) } catch { throw new Error(`lark-cli 输出不是 JSON：${clip(stdout, 300)}`) }
  if (j.ok === false) {
    const detail = JSON.stringify(j.error || j)
    if (isAuthError(detail)) throw new LarkAuthError(redact(detail))
    throw new Error(`lark-cli ${args.slice(0, 2).join(' ')} 失败：${clip(redact(detail), 400)}`)
  }
  return j
}

export async function larkAuthStatus(profile = '') {
  try {
    const { stdout } = await run(F.larkCli, [...(profile ? ['--profile', profile] : []), 'auth', 'status'], { timeout: 30000 })
    const u = JSON.parse(stdout).identities?.user || {}
    // needs_refresh = access token（2 小时）过期但 refresh token 还有效：下次调用自动续，不算异常
    const ok = (u.status === 'ready' || (u.status === 'needs_refresh' && u.available !== false)) && u.tokenStatus !== 'expired'
    return { ok, user: u.userName, tokenStatus: u.tokenStatus, expiresAt: u.expiresAt, refreshExpiresAt: u.refreshExpiresAt }
  } catch (e) {
    return { ok: false, error: e.message }
  }
}

export const hasTokenCache = () => fs.existsSync(TOKEN_CACHE)
