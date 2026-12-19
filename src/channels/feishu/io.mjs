// her chat 的出站：feishuIO（真的调飞书）和 stdoutIO（--no-send：不调任何飞书写接口，改成往 stdout 打 NDJSON，也不读历史 → 不补收）。
// 守护进程只通过这里的接口说话；所有文字在守护进程里先脱敏再交过来
import { replyCard, replyMessage, patchCard, sendCard, sendAttachment, addReaction, deleteReaction, lark } from '../../tools/feishu/feishu.mjs'
import { speak } from '../../tools/feishu/voice.mjs'

export function feishuIO() {
  return {
    reply: (id, title, md, template, { inThread = false, icon = null } = {}) => replyCard(id, title, md, { template, inThread, icon }),
    send: (title, md, template, uuidSalt, icon = null) => sendCard(title, md, { template, uuidSalt, icon }),
    replyCard: (id, card, { inThread = true } = {}) => replyMessage(id, 'interactive', card, { inThread }),
    patchCard: (id, card) => patchCard(id, card),
    attach: (id, file, name, buf) => sendAttachment(id, file, { name, buf }),
    speak: (id, text) => speak(text, { replyTo: id, inThread: true }), // MiniMax 合成 → 语音消息回复到话题
    react: (id, emoji) => addReaction(id, emoji),
    unreact: (id, reactionId) => deleteReaction(id, reactionId),
    history: async (chatId, start) => (await lark(['im', '+chat-messages-list', '--chat-id', chatId, '--as', 'bot', '--order', 'asc', '--start', start, '--page-all', '--no-reactions'])).data?.messages || [],
    threadHistory: async (threadId) => (await lark(['im', '+threads-messages-list', '--thread', threadId, '--as', 'bot', '--order', 'desc', '--page-size', '30', '--no-reactions'], { timeout: 60000 })).data?.messages || [],
    fetchMessage: async (id) => (await lark(['im', '+messages-mget', '--as', 'bot', '--message-ids', id, '--no-reactions'], { timeout: 30000 })).data?.messages?.[0] || null,
  }
}

export function stdoutIO(write = (s) => process.stdout.write(s + '\n')) {
  let n = 0
  const emit = (o) => write(JSON.stringify(o))
  const md = (card) => card.body?.elements?.[0]?.content
  return {
    noSend: true,
    reply: async (id, title, markdown, template, { inThread = false } = {}) => { emit({ action: 'reply', message_id: id, in_thread: inThread, title, template, markdown }); return [`om_fake_${++n}`] },
    send: async (title, markdown, template) => { emit({ action: 'send', title, template, markdown }); return [`om_fake_${++n}`] },
    replyCard: async (id, card, { inThread = true } = {}) => { const mid = `om_card_${++n}`; emit({ action: 'card', message_id: id, card_id: mid, in_thread: inThread, title: card.header.title.content, markdown: md(card) }); return { message_id: mid, root_id: id, thread_id: `omt_${id}` } },
    patchCard: async (id, card) => { emit({ action: 'patch', card_id: id, title: card.header.title.content, template: card.header.template, markdown: md(card) }) },
    attach: async (id, file, name) => { emit({ action: 'attach', message_id: id, file, name }); return { message_id: `om_file_${++n}` } },
    speak: async (id, text) => { emit({ action: 'speak', message_id: id, text }); return { durationMs: 0, billed: 0 } }, // 不调 MiniMax
    react: async (id, emoji) => { emit({ action: 'react', message_id: id, emoji }); return `reaction_${++n}` },
    unreact: async (id, reactionId) => { emit({ action: 'unreact', message_id: id, reaction_id: reactionId }) },
  }
}
