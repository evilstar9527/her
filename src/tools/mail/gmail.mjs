// Gmail 提供方：fetch 调 REST v1，零依赖。凭据在钥匙串（service 默认 her.gmail）：account `oauth-client` = OAuth 客户端 JSON，
// account <邮箱地址> = refresh token。access token 只放内存（过期前 60 秒换新，401 时强制刷新重试一次），不落盘；读出来的值都登记进脱敏表。
// 只用两个 scope：gmail.readonly（读）+ gmail.compose（草稿）。读取只调 messages.get / messages.list / threads.get / drafts.get，
// 永远不调 modify / trash / delete / batchModify，所以不会标记已读、改标签、删除或移动邮件。
// sendDraft（drafts.send）只给 her chat 守护进程在 用户 对预览卡片回复「发」后调用；MCP 工具里没有发送。
// HER_OFFLINE=1（测试）时 secrets.getService 一律读不到 → 不可用；测试注入 secretFn / fetchFn。
import * as secrets from '../../infrastructure/secrets.mjs'
import { registerSecret, clip, mapLimit } from '../../infrastructure/util.mjs'

export const API = 'https://gmail.googleapis.com/gmail/v1/users/me'
export const TOKEN_URL = 'https://oauth2.googleapis.com/token'
const TIMEOUT_MS = 20000

export class MailError extends Error {
  // code：no-credentials | auth | not-found | http | network；ambiguous：发送请求没拿到明确答复（可能已经发出去了）
  constructor(message, { code = 'http', status = null, ambiguous = false } = {}) { super(message); this.code = code; this.status = status; this.ambiguous = ambiguous }
}

// ---------------- MIME（纯函数） ----------------
const noCRLF = (s) => String(s ?? '').replace(/[\r\n]+/g, ' ').trim() // 头部注入防护
const ascii = (s) => /^[\x20-\x7e]*$/.test(s)
export const encodeWord = (s) => (ascii(s) ? s : `=?UTF-8?B?${Buffer.from(s).toString('base64')}?=`)
// 地址列表：字符串（逗号分隔）或数组 → ['a@b.com', 'Name <c@d.com>']
export function addrList(v) {
  const arr = Array.isArray(v) ? v : String(v ?? '').split(/[,;，；]/)
  return arr.map((x) => noCRLF(x)).filter(Boolean)
}
export const bareAddr = (a) => (String(a).match(/<([^<>]+)>/)?.[1] || String(a)).trim().toLowerCase()
function encodeAddr(a) {
  const m = a.match(/^\s*"?([^"<]*?)"?\s*<([^<>]+)>\s*$/)
  if (!m || !m[1]) return a
  return `${ascii(m[1]) ? `"${m[1].replace(/"/g, '')}"` : encodeWord(m[1])} <${m[2]}>`
}
// 返回 base64url 的 RFC 2822 原文
export function buildRaw({ from, to = [], cc = [], bcc = [], subject = '', body = '', inReplyTo = null, references = null }) {
  const h = []
  if (from) h.push(`From: ${noCRLF(from)}`)
  if (to.length) h.push(`To: ${to.map(encodeAddr).join(', ')}`)
  if (cc.length) h.push(`Cc: ${cc.map(encodeAddr).join(', ')}`)
  if (bcc?.length) h.push(`Bcc: ${bcc.map(encodeAddr).join(', ')}`)
  h.push(`Subject: ${encodeWord(noCRLF(subject))}`)
  if (inReplyTo) h.push(`In-Reply-To: ${noCRLF(inReplyTo)}`)
  if (references) h.push(`References: ${noCRLF(references)}`)
  h.push('MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64')
  const b64 = Buffer.from(String(body).replace(/\r?\n/g, '\r\n')).toString('base64').replace(/.{76}/g, '$&\r\n')
  return Buffer.from(`${h.join('\r\n')}\r\n\r\n${b64}`).toString('base64url')
}

// ---------------- 解析（纯函数） ----------------
const b64 = (d) => (d ? Buffer.from(d, 'base64url').toString('utf8') : '')
export const headerMap = (payload) => Object.fromEntries((payload?.headers || []).map((x) => [x.name.toLowerCase(), x.value]))
// RFC 2047 编码的头部（=?UTF-8?B?…?= / Q）解码；Gmail 返回的 headers 多数已经解码，草稿里我们自己写的可能没有
export function decodeWords(s) {
  return String(s ?? '').replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (m, cs, enc, txt) => {
    try {
      const buf = /b/i.test(enc) ? Buffer.from(txt, 'base64') : Buffer.from(txt.replace(/_/g, ' ').replace(/=([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))), 'latin1')
      return new TextDecoder(/utf-?8/i.test(cs) ? 'utf-8' : cs).decode(buf)
    } catch { return m }
  }).replace(/\?=\s+=\?/g, '?==?')
}
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
export function htmlToText(html) {
  return String(html ?? '')
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|tr|li|h[1-6]|table|blockquote)>/gi, '\n').replace(/<li[^>]*>/gi, '- ')
    .replace(/<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (m, href, t) => (t.replace(/<[^>]+>/g, '').trim() && !href.startsWith('mailto:') ? `${t} (${href})` : t))
    .replace(/<[^>]+>/g, '')
    .replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (m, e) => (e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : ENTITIES[e.toLowerCase()] ?? m))
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}
// payload 递归：正文优先 text/plain，没有就 text/html 去标签；有文件名或 attachmentId 的算附件（只列元数据）。html：有没有 text/html 部分（富文本）
export function parsePayload(payload) {
  const plain = [], html = [], attachments = []
  const walk = (p) => {
    if (!p) return
    const type = String(p.mimeType || '').toLowerCase()
    if (p.filename || (p.body?.attachmentId && !type.startsWith('text/'))) { attachments.push({ filename: p.filename || '(无名)', mimeType: p.mimeType || '', size: p.body?.size ?? 0 }); return }
    if (type === 'text/plain' && p.body?.data) plain.push(b64(p.body.data))
    else if (type === 'text/html' && p.body?.data) html.push(b64(p.body.data))
    for (const c of p.parts || []) walk(c)
  }
  walk(payload)
  const text = plain.length ? plain.join('\n\n') : htmlToText(html.join('\n'))
  return { text: text.replace(/\r\n/g, '\n').trim(), attachments, html: html.length > 0 }
}
// messages.get 的结果 → 统一结构；maxChars 限制正文长度
export function parseMessage(m, { maxChars = 20000 } = {}) {
  const h = headerMap(m.payload)
  const { text, attachments, html } = m.payload ? parsePayload(m.payload) : { text: '', attachments: [], html: false }
  return {
    id: m.id, threadId: m.threadId, labels: m.labelIds || [], unread: (m.labelIds || []).includes('UNREAD'), important: (m.labelIds || []).includes('IMPORTANT'),
    from: decodeWords(h.from || ''), to: decodeWords(h.to || ''), cc: decodeWords(h.cc || ''), bcc: decodeWords(h.bcc || ''), replyTo: decodeWords(h['reply-to'] || ''),
    subject: decodeWords(h.subject || ''), date: h.date || (m.internalDate ? new Date(Number(m.internalDate)).toISOString() : ''),
    internalDate: Number(m.internalDate) || null, snippet: m.snippet || '',
    messageIdHeader: h['message-id'] || null, references: h.references || null, inReplyTo: h['in-reply-to'] || null,
    body: text.length > maxChars ? text.slice(0, maxChars) : text, truncated: text.length > maxChars, bodyChars: text.length, attachments, html,
  }
}
// 草稿 → { draftId, messageId, threadId, to[], cc[], bcc[], subject, body, attachments, html, inReplyTo, references }
export function parseDraft(d) {
  const m = parseMessage(d.message || {}, { maxChars: Infinity })
  return { draftId: d.id, messageId: m.id, threadId: m.threadId, to: addrList(m.to), cc: addrList(m.cc), bcc: addrList(m.bcc), subject: m.subject, body: m.body, attachments: m.attachments, html: m.html, inReplyTo: m.inReplyTo, references: m.references }
}

// after/before：Date / 毫秒 / ISO 字符串 / YYYY-MM-DD → Gmail 搜索的 epoch 秒
export function epochSec(v) {
  if (v == null || v === '') return null
  const ms = v instanceof Date ? v.getTime() : typeof v === 'number' ? v : /^\d{4}-\d{2}-\d{2}$/.test(v) ? Date.parse(`${v}T00:00:00+08:00`) : Date.parse(v)
  if (!Number.isFinite(ms)) throw new MailError(`时间看不懂：${v}`, { code: 'bad-arg' })
  return Math.floor(ms / 1000)
}
export function buildQuery({ query = '', after = null, before = null, unreadOnly = false } = {}) {
  const parts = [String(query || '').trim()]
  const a = epochSec(after), b = epochSec(before)
  if (a != null) parts.push(`after:${a}`)
  if (b != null) parts.push(`before:${b}`)
  if (unreadOnly) parts.push('is:unread')
  return parts.filter(Boolean).join(' ')
}
// 已发邮件（parseMessage）和核对过的草稿内容是否一致：收件人、抄送、主题、正文（去首尾空白）
const addrSet = (v) => addrList(v).map(bareAddr).sort().join(',')
export const sameContent = (m, d) => addrSet(m.to) === addrSet(d.to) && addrSet(m.cc) === addrSet(d.cc) && String(m.subject ?? '').trim() === String(d.subject ?? '').trim() && String(m.body ?? '').replace(/\r\n/g, '\n').trim() === String(d.body ?? '').replace(/\r\n/g, '\n').trim()
export const reSubject = (s) => { const t = String(s ?? '').trim(); return /^re\s*[:：]/i.test(t) ? t : `Re: ${t}` }

// ---------------- 提供方 ----------------
// account：{ id, address, keychainService, webIndex }
export function gmailProvider(account, { fetchFn = (...a) => fetch(...a), secretFn = secrets.getService, now = Date.now } = {}) {
  const service = account.keychainService || 'her.gmail'
  let token = null // { value, exp }
  let credsP = null
  let authFail = null // { refresh, message }：换 token 时被拒（invalid_grant 等）的那个 refresh token；钥匙串换了新的才算恢复

  async function creds() {
    credsP ||= (async () => {
      const [clientRaw, refresh] = await Promise.all([secretFn(service, 'oauth-client'), secretFn(service, account.address)])
      if (!clientRaw || !refresh) return null
      let client
      try { client = JSON.parse(clientRaw) } catch { throw new MailError(`钥匙串 ${service}/oauth-client 不是 JSON`, { code: 'no-credentials' }) }
      if (!client?.client_id || !client?.client_secret) throw new MailError(`钥匙串 ${service}/oauth-client 缺 client_id / client_secret`, { code: 'no-credentials' })
      registerSecret(client.client_secret); registerSecret(refresh)
      return { client, refresh }
    })().catch((e) => { credsP = null; throw e })
    const c = await credsP
    if (!c) credsP = null // 缺凭据不缓存：补上之后不用重启
    return c
  }
  const missing = () => new MailError(`Gmail ${account.address} 没有凭据（钥匙串 ${service} / oauth-client 与 / ${account.address}），见 README「邮箱」`, { code: 'no-credentials' })

  async function accessToken(force = false) {
    if (!force && token && token.exp > now() + 60000) return token.value
    if (authFail) credsP = null // 上次被拒：每次现读钥匙串，重新授权后立刻用上新的
    const c = await creds()
    if (!c) throw missing()
    let r, j
    try {
      r = await fetchFn(TOKEN_URL, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: c.client.client_id, client_secret: c.client.client_secret, refresh_token: c.refresh, grant_type: 'refresh_token' }).toString(), signal: AbortSignal.timeout(TIMEOUT_MS) })
      j = await r.json().catch(() => ({}))
    } catch (e) { throw new MailError(`换 Gmail access token 失败：${e?.name === 'TimeoutError' ? '超时' : e.message}`, { code: 'network' }) }
    if (!r.ok || !j.access_token) {
      const why = j.error === 'invalid_grant' ? 'invalid_grant：授权已失效（改过密码、撤销过授权或半年没用），需要重新授权，见 README「邮箱」' : `HTTP ${r.status} ${j.error || ''}`
      const err = new MailError(`Gmail 授权失败：${why}`, { code: 'auth', status: r.status })
      // 凭据不再缓存：重新授权（钥匙串换了 refresh token / 客户端）后下一次调用直接读到新的，不用重启 her chat、mcp/mail
      if (r.status === 400 || r.status === 401) { authFail = { refresh: c.refresh, message: err.message }; credsP = null; token = null }
      throw err
    }
    authFail = null
    registerSecret(j.access_token)
    token = { value: j.access_token, exp: now() + (Number(j.expires_in) || 3600) * 1000 }
    return token.value
  }

  // method + path（相对 API）→ JSON。404 → MailError not-found。send：只试一次，网络错误/超时/无 JSON 的 5xx 标 ambiguous
  async function api(method, p, body, { send = false } = {}) {
    for (let attempt = 0; ; attempt++) {
      const t = await accessToken(attempt > 0)
      let r, j
      try {
        r = await fetchFn(`${API}${p}`, { method, headers: { authorization: `Bearer ${t}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(TIMEOUT_MS) })
        j = await r.json().catch(() => null)
      } catch (e) {
        throw new MailError(`Gmail ${method} ${p.split('?')[0]} 网络错误：${e?.name === 'TimeoutError' ? '超时' : e.message}`, { code: 'network', ambiguous: send })
      }
      if (r.status === 401 && attempt === 0) { credsP = null; continue } // 强制换 token 前重读钥匙串
      if (r.ok) return j ?? {}
      const msg = `Gmail ${method} ${p.split('?')[0]} → HTTP ${r.status}${j?.error?.message ? ` ${clip(j.error.message, 200)}` : ''}`
      throw new MailError(msg, { code: r.status === 404 ? 'not-found' : r.status === 401 || r.status === 403 ? 'auth' : 'http', status: r.status, ambiguous: send && r.status >= 500 && !j })
    }
  }

  const meta = (id) => api('GET', `/messages/${encodeURIComponent(id)}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Cc&metadataHeaders=Subject&metadataHeaders=Date`)
  const webLink = (messageId) => `https://mail.google.com/mail/u/${account.webIndex ?? 0}/#all/${messageId}`
  const draftLink = (messageId) => `https://mail.google.com/mail/u/${account.webIndex ?? 0}/#drafts?compose=${messageId}`

  // 回复：取原信头部，算收件人 / 抄送 / 主题 / In-Reply-To / References / threadId
  async function replyContext(replyToId, replyAll) {
    const o = parseMessage(await api('GET', `/messages/${encodeURIComponent(replyToId)}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Cc&metadataHeaders=Reply-To&metadataHeaders=Subject&metadataHeaders=Message-ID&metadataHeaders=References`))
    const me = account.address.toLowerCase()
    const to = addrList(o.replyTo || o.from)
    const seen = new Set(to.map(bareAddr))
    const cc = replyAll ? [...addrList(o.to), ...addrList(o.cc)].filter((a) => { const b = bareAddr(a); if (b === me || seen.has(b)) return false; seen.add(b); return true }) : []
    return { to, cc, subject: reSubject(o.subject), threadId: o.threadId, inReplyTo: o.messageIdHeader, references: [o.references, o.messageIdHeader].filter(Boolean).join(' ') || null }
  }
  const draftOut = (d) => ({ ...d, link: draftLink(d.messageId) })

  return {
    id: account.id, provider: 'gmail', address: account.address,
    // 有凭据、且不是刚被 Google 拒掉的那个 refresh token（授权失效时不挂 mail、不写系统提示；重新授权后自动恢复）
    async available() { try { if (authFail) credsP = null; const c = await creds(); return !!c && !(authFail && authFail.refresh === c.refresh) } catch { return false } },
    authError: () => authFail?.message || null,
    async status() {
      const c = await creds().catch((e) => ({ error: e.message }))
      if (!c) return { ok: false, detail: `凭据缺失（钥匙串 ${service} / oauth-client、/ ${account.address}）` }
      if (c.error) return { ok: false, detail: c.error }
      try { await accessToken(true); return { ok: true, detail: 'token 正常' } } catch (e) { return { ok: false, detail: e.message } }
    },
    webLink, draftLink,
    async search({ query = '', after = null, before = null, unreadOnly = false, limit = 20 } = {}) {
      const q = buildQuery({ query, after, before, unreadOnly })
      const n = Math.max(1, Math.min(Number(limit) || 20, 100))
      const list = await api('GET', `/messages?maxResults=${n}${q ? `&q=${encodeURIComponent(q)}` : ''}`)
      const msgs = await mapLimit(list.messages || [], 5, async (m) => { try { return parseMessage(await meta(m.id)) } catch (e) { if (e.code === 'not-found') return null; throw e } })
      return { query: q, estimate: list.resultSizeEstimate ?? null, messages: msgs.filter(Boolean).map(({ body, truncated, bodyChars, attachments, ...x }) => ({ ...x, link: webLink(x.id) })) }
    },
    async read({ id, maxChars = 20000 }) {
      if (!id) throw new MailError('需要邮件 id', { code: 'bad-arg' })
      return { ...parseMessage(await api('GET', `/messages/${encodeURIComponent(id)}?format=full`), { maxChars }), link: webLink(id) }
    },
    async thread({ threadId, maxChars = 30000 }) {
      if (!threadId) throw new MailError('需要 threadId', { code: 'bad-arg' })
      const t = await api('GET', `/threads/${encodeURIComponent(threadId)}?format=full`)
      const msgs = t.messages || []
      const per = Math.max(1000, Math.floor(maxChars / Math.max(1, msgs.length)))
      return { threadId: t.id, messages: msgs.map((m) => ({ ...parseMessage(m, { maxChars: per }), link: webLink(m.id) })) }
    },
    // 事件驱动的 Companion（src/life/initiative）用：当前 historyId；自 startHistoryId 以来新进某个标签的邮件 id（只读）。
    // startHistoryId 太旧（Gmail 只保留约一周）时 history.list 返回 404 → MailError not-found，调用方改用搜索兜底
    async profile() { const p = await api('GET', '/profile'); return { historyId: p.historyId ? String(p.historyId) : null, address: p.emailAddress || account.address } },
    async history({ startHistoryId, labelId = 'INBOX', max = 200 }) {
      if (!startHistoryId) throw new MailError('需要 startHistoryId', { code: 'bad-arg' })
      const ids = []
      let pageToken = null
      let historyId = String(startHistoryId)
      for (let page = 0; page < 10; page++) {
        const q = `startHistoryId=${encodeURIComponent(startHistoryId)}&historyTypes=messageAdded&maxResults=100${labelId ? `&labelId=${encodeURIComponent(labelId)}` : ''}${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`
        const r = await api('GET', `/history?${q}`)
        if (r.historyId) historyId = String(r.historyId)
        for (const h of r.history || []) for (const a of h.messagesAdded || []) if (a.message?.id && !ids.includes(a.message.id)) ids.push(a.message.id)
        pageToken = r.nextPageToken
        if (!pageToken) break
      }
      return { historyId, ids: ids.slice(-max), more: ids.length > max || !!pageToken } // 太多时留最新的 max 封（合盖很久之后，旧的反正过时了）
    },
    async createDraft({ to, cc, subject, body = '', replyToId = null, replyAll = false }) {
      let ctx = { to: [], cc: [], subject: '', threadId: null, inReplyTo: null, references: null }
      if (replyToId) ctx = await replyContext(replyToId, replyAll)
      const toList = to != null && addrList(to).length ? addrList(to) : ctx.to
      const ccList = cc != null ? addrList(cc) : ctx.cc
      const subj = subject != null && String(subject).trim() ? String(subject) : ctx.subject
      if (!toList.length) throw new MailError('需要收件人 to', { code: 'bad-arg' })
      const raw = buildRaw({ from: account.address, to: toList, cc: ccList, subject: subj, body, inReplyTo: ctx.inReplyTo, references: ctx.references })
      const d = await api('POST', '/drafts', { message: { raw, ...(ctx.threadId ? { threadId: ctx.threadId } : {}) } })
      return draftOut({ draftId: d.id, messageId: d.message?.id, threadId: d.message?.threadId || ctx.threadId, to: toList, cc: ccList, subject: subj, body: String(body), attachments: [], inReplyTo: ctx.inReplyTo, references: ctx.references })
    },
    async getDraft({ draftId }) {
      if (!draftId) throw new MailError('需要 draftId', { code: 'bad-arg' })
      try { return draftOut(parseDraft(await api('GET', `/drafts/${encodeURIComponent(draftId)}?format=full`))) } catch (e) { if (e.code === 'not-found') return null; throw e }
    },
    // 整封替换：没给的字段沿用原草稿；回复关系（threadId / In-Reply-To / References）、密送保留。带附件、富文本（Gmail 网页写的 HTML）的不改写
    async updateDraft({ draftId, to, cc, subject, body }) {
      const cur = await this.getDraft({ draftId })
      if (!cur) throw new MailError(`草稿 ${draftId} 不存在（可能已发送或删除）`, { code: 'not-found' })
      if (cur.attachments?.length) throw new MailError('这封草稿带附件，改写会丢掉附件：请在 Gmail 里直接改', { code: 'bad-arg' })
      if (cur.html) throw new MailError('这封草稿是富文本（含 HTML 格式，多半是在 Gmail 网页里写的），改写会变成纯文本、丢掉格式：请在 Gmail 里直接改', { code: 'bad-arg' })
      const next = { to: to != null ? addrList(to) : cur.to, cc: cc != null ? addrList(cc) : cur.cc, bcc: cur.bcc || [], subject: subject != null ? String(subject) : cur.subject, body: body != null ? String(body) : cur.body }
      if (!next.to.length) throw new MailError('需要收件人 to', { code: 'bad-arg' })
      const raw = buildRaw({ from: account.address, ...next, inReplyTo: cur.inReplyTo, references: cur.references })
      const d = await api('PUT', `/drafts/${encodeURIComponent(draftId)}`, { id: draftId, message: { raw, ...(cur.threadId ? { threadId: cur.threadId } : {}) } })
      return draftOut({ ...cur, ...next, draftId: d.id || draftId, messageId: d.message?.id || cur.messageId, threadId: d.message?.threadId || cur.threadId })
    },
    // 只供 her chat 守护进程调用（用户 对预览卡片回复「发」之后）。verified：守护进程核对过指纹的草稿内容（纯文本、无附件）——
    // 发送时按它重建整封原文一起提交（drafts.send 带 message.raw），核对之后草稿被别人改过也不会发出改后的版本；
    // 发完再取一次已发邮件比对收件人/抄送/主题/正文，mismatch=true 表示发出去的和核对过的不一致（调用方要告警）
    async sendDraft({ draftId, verified = null }) {
      if (!draftId) throw new MailError('需要 draftId', { code: 'bad-arg' })
      const message = verified ? { raw: buildRaw({ from: account.address, to: verified.to, cc: verified.cc, bcc: verified.bcc || [], subject: verified.subject, body: verified.body, inReplyTo: verified.inReplyTo, references: verified.references }), ...(verified.threadId ? { threadId: verified.threadId } : {}) } : null
      const r = await api('POST', '/drafts/send', { id: draftId, ...(message ? { message } : {}) }, { send: true })
      let mismatch = null
      if (verified && r.id) {
        try { mismatch = !sameContent(parseMessage(await api('GET', `/messages/${encodeURIComponent(r.id)}?format=full`), { maxChars: Infinity }), verified) } catch { mismatch = null } // 取不到不算不一致
      }
      return { id: r.id, threadId: r.threadId, labels: r.labelIds || [], mismatch }
    },
  }
}
