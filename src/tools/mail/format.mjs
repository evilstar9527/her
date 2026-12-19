import { untrustedBlock } from '../work/trust.mjs'

export const DRAFT_EVENTS = '.mail-drafts.jsonl'

// 不可信内容：随机分界 + 标注（trust.untrustedBlock）
export const untrusted = (text, nonce) => untrustedBlock(text, { tag: 'UNTRUSTED_MAIL', what: '邮件内容', nonce })
export const when = (m) => (m.internalDate ? new Date(m.internalDate).toISOString().replace('T', ' ').slice(0, 16) + 'Z' : m.date || '')
const attLine = (a) => (a?.length ? `附件：${a.map((x) => `${x.filename}（${x.mimeType || '?'}，${Math.round((x.size || 0) / 1024)}KB）`).join('；')}` : '')
export const msgText = (m) => [
  `id: ${m.id}  thread: ${m.threadId}${m.unread ? '  [未读]' : ''}`,
  `时间: ${when(m)}`, `From: ${m.from}`, `To: ${m.to}`, m.cc ? `Cc: ${m.cc}` : '', `Subject: ${m.subject || '（无主题）'}`, attLine(m.attachments),
  '', m.body || '（没有正文）', m.truncated ? `\n…（正文共 ${m.bodyChars} 字，已截断）` : '',
].filter((x, i) => x !== '' || i === 7).join('\n')
