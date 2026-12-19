// 邮箱（tools/mail/index.mjs 的 chatMail()：tools / getDraft / sendDraft / hash / blocker）：私聊会话挂 mail MCP + 系统提示的邮箱规则；
// 会话建了草稿（mail_draft_create 往 outbox 写事件）→ 守护进程自己 getDraft 发预览卡片；对预览卡片回复「发」由守护进程发出（不交给 claude、不排队）。
// 有过预览卡片的话题里"发吧""发出去"之类的短消息也固定回复，不交给模型。d.mail 运行时读（测试会替换）；null = 不接
import { config } from '../../../infrastructure/config.mjs'
import { cardBytes } from '../../../tools/feishu/feishu.mjs'
import { DRAFT_EVENTS } from '../../../tools/mail/format.mjs'
import { clip, localStamp, log, redact } from '../../../infrastructure/util.mjs'
import { readOutboxEvents } from '../../../tools/work/attach.mjs'
import { findThread, isSendReply, isSendIntent, draftCardMd, draftPreviewContent, draftBlockedFooter, pruneDrafts, grey } from '../../../tasks/thread-state.mjs'

export function mailCap(d) {
  d.state.mailDrafts ||= {}
  const sends = new Set() // 进行中的「发」（不在入站串行链里跑，见 onMessage）
  const locks = new Set() // 正在发的预览卡片 id：同一张卡片同时只有一个「发」在处理
  const drafts = () => d.state.mailDrafts

  async function patch(cardId, content) {
    try { await d.io.patchCard(cardId, d.cardOf(content)) } catch (e) { log(`chat 更新草稿卡片 ${cardId} 失败：${e.message}`) }
  }

  // 读 outbox 里 mail MCP 写的草稿事件，逐条发预览卡片。同一次运行串行
  function pick(cur) {
    if (!d.mail || !cur.outbox) return Promise.resolve()
    cur.draftChain = (cur.draftChain || Promise.resolve()).then(async () => {
      for (const ev of readOutboxEvents(cur, DRAFT_EVENTS, 'draftLines')) {
        if (typeof ev?.draftId !== 'string' || !/^[\w-]{1,128}$/.test(ev.draftId)) continue
        await preview(cur.job, { account: typeof ev.account === 'string' ? ev.account : undefined, draftId: ev.draftId })
      }
    }).catch((e) => log(`chat 草稿预览失败：${redact(e.message)}`))
    return cur.draftChain
  }

  // 在话题里发一张草稿预览卡片（回复 replyToId）。内容由守护进程自己 getDraft 生成，事件里只信 account + draftId。
  // 同一封草稿已有内容相同的待发预览就不重复发；内容变了：旧预览作废（卡片改灰），以新卡片为准。返回卡片 id 或 null
  async function preview(job, { account, draftId }, { replyToId = job.messageId, note = '' } = {}) {
    let dr
    try { dr = await d.mail.getDraft({ account, draftId }) } catch (e) { log(`chat 取草稿 ${draftId} 失败（不发预览）：${redact(e.message)}`); return null }
    if (!dr) { log(`chat 草稿 ${draftId} 不存在（不发预览）`); return null }
    const hash = d.mail.hash(dr)
    const same = Object.entries(drafts()).filter(([, e]) => e.account === dr.account && e.draftId === dr.draftId && e.status === 'pending')
    const dup = same.find(([, e]) => e.hash === hash)
    if (dup) return dup[0]
    // 能代发的：卡片显示全文（用户 看到的就是要发出去的全部内容）；不能代发的（太长、含疑似密钥、附件、富文本）只显示前段，页脚说明去 Gmail 发
    const chars = config.mail?.previewChars || 400
    let blocked = d.mail.blocker?.(dr) || null
    let content = draftPreviewContent(dr, { blocked, note, chars })
    if (!blocked && cardBytes(d.cardOf(content)) > config.feishu.cardMaxBytes) { blocked = '卡片放不下全文'; content = draftPreviewContent(dr, { blocked, note, chars }) }
    const md = draftCardMd(dr, { chars, full: !blocked }) // 存进 mailDrafts：之后改卡片状态时复用
    let cardId = null
    try { cardId = (await d.io.replyCard(replyToId, d.cardOf(content), { inThread: true }))?.message_id || null } catch (e) { log(`chat 草稿预览卡片发送失败：${e.message}`) }
    if (!cardId) return null
    for (const [id, e] of same) {
      e.status = 'superseded'
      patch(id, { title: '草稿预览 · 已作废', md: `${e.md}\n\n${grey('草稿后来改过，这张预览作废；以新的预览卡片为准。')}`, template: 'grey' })
    }
    drafts()[cardId] = { account: dr.account, draftId: dr.draftId, hash, threadKey: job.threadKey || null, md, createdAt: d.now(), status: 'pending', ...(blocked ? { blocked } : {}) }
    d.addThreadCard(job.threadKey, cardId) // 对预览卡片的其他回复照常归到这个话题
    pruneDrafts(drafts(), d.now())
    d.save()
    log(`chat 草稿预览 ${cardId}（${dr.account} ${dr.draftId}）`)
    return cardId
  }

  // 「发」对准了哪张预览卡片：回复的是预览卡片（含过期墓碑）→ { cardId }；没对准、但所在话题有过预览卡片 → { hint: 待发张数 }（固定回复）；
  // 否则 null（照常交给 claude）。exact：整句「发」（只有它会真的发；"发吧"之类只提示）
  function target(msg, exact = true) {
    if (msg.replyTo && drafts()[msg.replyTo]) return { cardId: msg.replyTo, exact }
    const t = findThread(d.threads, msg)
    const mine = t ? Object.values(drafts()).filter((e) => e.threadKey === t.key) : []
    return mine.length ? { hint: mine.filter((e) => e.status === 'pending').length, exact } : null
  }

  async function sendFor(draft, msg) {
    const { cardId, hint = 0, exact = true } = draft
    const r = (title, md, template = 'grey') => d.reply(msg.messageId, title, md, template, { inThread: true })
    if (cardId && !exact) return r('没发', '要由 her 发出这封，请对这张「草稿预览」卡片回复一个字「发」（整句）。模型不会替你发信。')
    if (draft.unknownCard) return r('没发', '这张「草稿预览」卡片 her 没有登记（排版测试卡片，或 her 的状态丢失过），不据此发送。要发请让 Companion 重新出一张预览，或在 Gmail 里自己点发送。')
    if (draft.top) return r('没发', '单独一个「发」her 不知道要发哪封：请对那张「草稿预览」卡片点**回复**，只写一个字「发」。')
    if (!cardId) return r('没发', hint ? `本话题有 ${hint} 张待发的草稿预览：要发哪封，请对那张「草稿预览」卡片点**回复**，只写一个字「发」。` : '本话题没有待发的草稿预览（已发出、已作废或已过期）。要发的话请让 Companion 重新出一张预览，或在 Gmail 里自己点发送。')
    if (locks.has(cardId)) return r('正在发', '这封正在发送，稍等结果。')
    locks.add(cardId)
    try { return await sendLocked(cardId, msg, r) } finally { locks.delete(cardId) }
  }

  // 守护进程发草稿：重新取草稿 → 核对内容指纹 → 能代发（卡片显示了全部内容）→ drafts.send（带按核对过的内容重建的原文）。
  // 发之前先落盘 sending：中途崩溃也不会盲目重发；下次「发」时先看草稿还在不在（发成功 Gmail 会删掉草稿）再决定
  async function sendLocked(cardId, msg, r) {
    const e = drafts()[cardId]
    const stamp = (t) => localStamp(t).slice(5)
    if (e.status === 'sent') return r('已经发过了', `这封在 ${stamp(e.sentAt)} 已经发出，不会重复发送。`)
    if (e.status === 'probably-sent') return r('没再发', '这封上次发送结果不确定，之后草稿已不在草稿箱，大概率已经发出；不会再发。请到 Gmail「已发送」确认。')
    if (e.status === 'superseded') return r('这张预览已作废', '草稿后来改过，请对最新的那张「草稿预览」卡片回复「发」。')
    if (e.status === 'expired') return r('这张预览已过期', `预览超过 30 天，不再据此发送。要发的话请让 Companion 重新出一张预览，或在 Gmail 里自己点发送。`)
    const onIt = d.react(msg.messageId, 'OnIt')
    try {
      let dr
      try { dr = await d.mail.getDraft({ account: e.account, draftId: e.draftId }) } catch (err) { return r('没发', `读不到这封草稿，没有发送：${clip(redact(err.message), 200)}`, 'red') }
      if (e.status === 'sending' || e.status === 'unknown') { // 上次结果不确定：草稿不在了 = 大概率已发出；还在 = 上次没发出去，照常核对后再发
        if (!dr) {
          e.status = 'probably-sent'; d.save()
          patch(cardId, { title: '草稿 · 大概率已发出', md: `${e.md}\n\n${grey('上次发送结果不确定，之后草稿已不在草稿箱（发送成功时 Gmail 会删掉草稿）。')}`, template: 'orange' })
          return r('大概率已经发出', '上次发送结果不确定；现在草稿已不在草稿箱（发送成功时 Gmail 会删掉草稿），所以大概率已经发出，不再发送。请到 Gmail「已发送」确认。', 'orange')
        }
        log(`chat 草稿 ${e.draftId} 上次发送结果不确定，草稿还在：按没发出处理`)
        e.status = 'pending'; delete e.sendAt; d.save()
      }
      if (e.status !== 'pending') return r('没发', `这张预览已失效（${e.status === 'gone' ? '草稿不存在了' : '草稿内容和预览不一致'}），请看本话题里更新的预览卡片。`)
      if (!dr) {
        e.status = 'gone'; d.save()
        patch(cardId, { title: '草稿预览 · 草稿已不存在', md: `${e.md}\n\n${grey('草稿已不在草稿箱（可能在 Gmail 里发掉或删掉了），没有发送。')}`, template: 'grey' })
        return r('没发', '这封草稿已经不在草稿箱里了（可能你在 Gmail 里发掉或删掉了），her 没有发送。')
      }
      if (d.mail.hash(dr) !== e.hash) {
        e.status = 'changed'; d.save()
        patch(cardId, { title: '草稿预览 · 内容已变，没发', md: `${e.md}\n\n${grey('草稿在预览之后被改过，按这张预览发送已取消。')}`, template: 'grey' })
        const fresh = await preview({ messageId: msg.messageId, threadKey: e.threadKey }, { account: e.account, draftId: e.draftId }, { note: '草稿在上次预览后被改过，下面是最新内容；确认无误请对**这张**卡片回复「发」。' })
        return fresh ? null : r('没发', '草稿在预览之后被改过，没有发送；新的预览卡片没发出来，请在 Gmail 里检查后自己点发送。', 'orange')
      }
      const why = e.blocked || d.mail.blocker?.(dr) || null
      if (why) return r('没发', draftBlockedFooter(why))
      e.status = 'sending'; e.sendAt = d.now(); d.save()
      try {
        const res = await d.mail.sendDraft({ account: e.account, draftId: e.draftId, verified: dr })
        if (res?.dryRun) {
          e.status = 'pending'; delete e.sendAt; d.save()
          return r('演练：没有真的发送', 'her chat 以 --stdin / --no-send 运行（调试模式），「发」只走流程、不调 Gmail 发送。')
        }
        Object.assign(e, { status: 'sent', sentAt: d.now(), sentId: res?.id || null, ...(res?.mismatch ? { mismatch: true } : {}) }); d.save()
        log(`chat 草稿已发送 ${e.account} ${e.draftId} → ${res?.id || '?'}${res?.mismatch ? '（⚠️ 发出的内容和核对过的不一致）' : ''}`)
        if (res?.mismatch) {
          await patch(cardId, { title: `已发送 · 内容和预览不一致 · ${stamp(e.sentAt)}`, md: `${e.md}\n\n${grey('⚠️ 已发出，但 Gmail「已发送」里这封的收件人/主题/正文和这张预览不一致。')}`, template: 'red' })
          return r('⚠️ 发出去的内容和预览不一致', '已经发出，但发出后核对：Gmail「已发送」里这封的收件人、抄送、主题或正文和你确认的预览不一致（草稿可能在核对后被别处改过）。请立刻去「已发送」检查，必要时补发更正。', 'red')
        }
        await patch(cardId, { title: `已发送 · ${stamp(e.sentAt)}`, md: `${e.md}\n\n${grey(`已由 her 发出（${stamp(e.sentAt)}，你回复了「${clip(msg.text.trim(), 10)}」）`)}`, template: 'green' })
        await d.react(msg.messageId, 'DONE')
        return null
      } catch (err) {
        const why = clip(redact(err.message), 200)
        if (err.ambiguous) {
          e.status = 'unknown'; d.save()
          patch(cardId, { title: '草稿 · 发送结果不确定', md: `${e.md}\n\n${grey(`发送时${why}，不确定发出去没有。`)}`, template: 'orange' })
          return r('发送结果不确定', `发送时${why}，不知道发出去没有。请到 Gmail「已发送」里确认；也可以过一会儿再对预览卡片回复「发」：草稿已不在就当作已发出、不再发，还在就说明没发出去、会重新核对后再发。`, 'orange')
        }
        e.status = 'pending'; delete e.sendAt; d.save()
        log(`chat 草稿发送失败 ${e.draftId}：${why}`)
        return r('没发出去', `发送失败：${why}\n\n草稿还在，可以再对预览卡片回复「发」重试，或在 Gmail 里点发送。`, 'red')
      }
    } finally { d.unreact(msg.messageId, await onIt) }
  }

  return {
    name: 'mail', preview, inflight: () => [...sends],
    // 邮箱工具：{ server, prompt }；不接或出错都不挂。授权失效（invalid_grant）时不挂，并立刻跑一次健康检查（新坏的才推卡片）
    async onBeforeRun(cur) {
      cur.mailOn = false
      if (!d.mail?.tools) return null
      let r
      try { r = (await d.mail.tools()) || {} } catch (e) { log(`chat 邮箱接入失败（本次不接）：${redact(e.message)}`); return null }
      const known = d.state.health?.failing || {}
      if (r.authErrors?.some((e) => !(`mail:${e.id}` in known))) d.cap.health?.check('mail-auth')
      cur.mailOn = !!r.server
      return { mcp: { mail: r.server || null }, tools: r.prompt || '' }
    },
    onToolResult: (cur) => { if (cur.mailOn) pick(cur) }, // mail_draft_create 可能刚写了草稿事件
    async onRunEnd(cur) { if (cur.mailOn) await pick(cur) }, // 运行中没来得及处理的草稿事件
    // 「发」：发送要等网络（最长约 1 分钟），不在入站串行链里等，免得 /stop 等后续消息排在它后面；同一张卡片由 locks 串行
    async onMessage(msg, { plain }) {
      if (!plain || !d.mail) return null
      const exact = isSendReply(msg.text)
      let draft = exact || isSendIntent(msg.text) ? target(msg, exact) : null
      if (!draft && exact) {
        if (!msg.replyTo && !msg.threadId && !msg.rootId) draft = { top: true, exact } // 顶层单独一个「发」：不知道发哪封，固定回复
        else if (msg.replyTo) { const p = await d.fetchParent(msg.replyTo); if (p && /草稿预览/.test(p.text)) draft = { unknownCard: true, exact } } // 回复的是没登记的预览卡片（测试卡片、状态丢失）
      }
      if (!draft) return null
      d.save()
      log(`chat 收到 ${msg.messageId}（「${clip(msg.text.trim(), 10)}」${draft.cardId ? `→ 草稿预览 ${draft.cardId}` : '，没有对准预览卡片'}）`)
      const p = sendFor(draft, msg).catch((e) => log(`chat 发草稿出错：${redact(e.stack || e.message)}`)).finally(() => sends.delete(p))
      sends.add(p)
      return 'mail-send'
    },
    statusLines: () => (d.mail ? [`- 邮箱：待发的草稿预览 ${Object.values(drafts()).filter((e) => e.status === 'pending').length} 张（对预览卡片回复「发」由 her 发出）`] : []),
  }
}
