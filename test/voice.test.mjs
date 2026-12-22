import '../scripts/test-env.mjs' // 必须第一个：HER_OFFLINE=1，临时 HER_HOME / HER_BRAIN
// Companion 的语音：speakable、计费估算与每日额度、MiniMax 合成（注入 fetch / ffmpeg）、飞书 sendAudio（mock fetch）、
// 主动消息配语音、companion_speak 工具、守护进程发语音 / 语音消息固定回复 / /companion voice。不调真实 MiniMax、不发真实飞书。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const { config } = await import('../src/infrastructure/config.mjs')
const voice = await import('../src/tools/feishu/voice.mjs')
const { speakable, estimateBilled, synthesize, usedToday, voiceKey, voiceStatusLine, speakGuide, voiceCommand, SPEAK_EVENTS, reserve, budgetLeft } = voice
const { guardDecision } = await import('../src/tools/work/guard.mjs')
const { chatEnv } = await import('../src/tools/work/runner.mjs')
const { sendAudio, audioUuid, TOKEN_CACHE } = await import('../src/tools/feishu/feishu.mjs')
const { summarizeActivity, pollActivity } = await import('../src/life/perception/activity.mjs')
const { runCycle } = await import('../src/life/initiative/index.mjs')
const { loadGateState } = await import('../src/life/initiative/state.mjs')
const { loadCompanionState, updateCompanionState } = await import('../src/core/settings.mjs')
const { callTool, activeTools } = await import('../src/channels/mcp/brain-server.mjs')
const { ChatDaemon, AUDIO_REPLY } = await import('../src/core/daemon.mjs')
const { mcpConfigPath } = await import('../src/tasks/run-session.mjs')
const { setVoice } = await import('../src/core/control.mjs')

const tmp = (p = 'her-voice-') => fs.mkdtempSync(path.join(os.tmpdir(), p))
const flush = async (n = 20) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)) }
const VCFG = { ...config.companion.voice, provider:'minimax',base:'https://api.minimaxi.com',model:'speech-2.8-hd',voiceId:'Chinese (Mandarin)_Warm_Bestie', enabled: true, dailyBillableBudget: 100, maxChars: 300 }
const FAKE_KEY = globalThis.crypto.randomUUID()
const NOW = new Date('2026-12-14T12:00:00+08:00')

// ---------------- speakable / 估算 ----------------
test('speakable：去掉代码块、行内代码反引号、链接（留文字）、URL、标签、markdown 符号、表情；行尾补句号；密钥不念', () => {
  const md = [
    '# 晚安', '', '**用户**，今天辛苦了 :smile: 😀', '- 看 [这篇](https://x.com/a) 和 https://a.b/c', '```js', 'const a = 1', '```',
    '用 `her status` 看看', "<font color='grey'>灰字</font>", '| a | b |', '|---|---|', '| 1 | 2 |', '> 早点睡', '2026.12.14 记一下', 'token: ghp_abcdef' + 'x'.repeat(24),
  ].join('\n')
  const s = speakable(md)
  assert.equal(s.includes('```'), false)
  assert.equal(/https?:|\[|\]|\*|#|`|>|\||😀|:smile:|<font/.test(s), false, s)
  assert.match(s, /^晚安。用户，今天辛苦了。看 这篇 和。用 her status 看看。灰字。a，b。1，2。早点睡。2026\.12\.14 记一下。/)
  assert.equal(/ghp_|密钥已隐去/.test(s), false, s)
  assert.equal(speakable('&#42;转义&#42;的 &amp; 符号'), '转义的 & 符号')
})

test('speakable：超过 maxChars 截到句末；没有句末截到逗号加"…"；都没有硬截', () => {
  assert.equal(speakable('一二三四五。六七八九十。一二三四五六七八九十', 12), '一二三四五。六七八九十。')
  assert.equal(speakable('一二三四五，六七八九十一二三四五六七八九十', 12), '一二三四五…')
  assert.equal(speakable('一二三四五六七八九十一二三四五', 10), '一二三四五六七八九十…')
  assert.equal(speakable('```\n只有代码\n```'), '')
})

test('speakable：时间（9:30-10:30、8:30:00）不被当成表情短码删掉；:smile: :+1: 照删', () => {
  assert.equal(speakable('明天 9:30-10:30 有个评审会'), '明天 9:30-10:30 有个评审会')
  assert.equal(speakable('14:00-15:30 开会，别忘了'), '14:00-15:30 开会，别忘了')
  assert.equal(speakable('明早 8:30:00 开会'), '明早 8:30:00 开会')
  assert.equal(speakable('好的 :smile: 走 :+1:'), '好的 走')
})

test('estimateBilled：汉字与全角标点 2，其他 1', () => {
  assert.equal(estimateBilled('你好ab，'), 2 + 2 + 1 + 1 + 2)
  assert.equal(estimateBilled(''), 0)
})

test('voiceKey：HER_OFFLINE=1 时钥匙串和环境变量都不读', async () => {
  assert.equal(await voiceKey({ env: { HER_OFFLINE: '1', MINIMAX_API_KEY: FAKE_KEY } }), null)
})

// ---------------- 合成 ----------------
function fakeMiniMax({ status = 0, usage = 12, length = 1500, audio = Buffer.from('mp3data').toString('hex'), http = 200, raw = null } = {}) {
  const calls = []
  const fetch = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) })
    const body = raw ?? JSON.stringify({ base_resp: { status_code: status, status_msg: status ? `bad key ${FAKE_KEY}` : 'success' }, data: status ? null : { audio }, extra_info: { audio_length: length, usage_characters: usage } })
    return new Response(body, { status: http })
  }
  return { fetch, calls }
}
function fakeFfmpeg() {
  const calls = []
  const run = async (cmd, args, opts) => { calls.push({ cmd, args, input: opts.input }); fs.writeFileSync(args.at(-1), Buffer.from('OggS-opus')); return { stdout: '', stderr: '' } }
  return { run, calls }
}

test('synthesize：请求体（模型、音色、mp3）、Bearer key；hex 解码后 mp3 走 stdin 给 ffmpeg 转 opus；按 usage_characters 记账', async () => {
  const dir = tmp()
  const ledger = path.join(dir, 'voice-usage.json')
  const mm = fakeMiniMax({ usage: 12 })
  const ff = fakeFfmpeg()
  const r = await synthesize('**晚安**，早点睡。', { cfg: VCFG, fetch: mm.fetch, run: ff.run, key: FAKE_KEY, ledger, tmpDir: dir, now: NOW })
  assert.equal(mm.calls[0].url, 'https://api.minimaxi.com/v1/t2a_v2')
  assert.equal(mm.calls[0].init.headers.Authorization, `Bearer ${FAKE_KEY}`)
  const b = mm.calls[0].body
  assert.deepEqual([b.model, b.text, b.stream, b.voice_setting.voice_id, b.audio_setting.format], ['speech-2.8-hd', '晚安，早点睡。', false, 'Chinese (Mandarin)_Warm_Bestie', 'mp3'])
  assert.equal(ff.calls[0].cmd, process.platform==='darwin'?'/opt/homebrew/bin/ffmpeg':'ffmpeg')
  assert.deepEqual(ff.calls[0].args.slice(4, 15), ['-f', 'mp3', '-i', 'pipe:0', '-c:a', 'libopus', '-b:a', '32k', '-ar', '16000', '-ac'])
  assert.equal(ff.calls[0].input.toString(), 'mp3data')
  assert.equal(r.opus.toString(), 'OggS-opus')
  assert.deepEqual([r.durationMs, r.billed, r.text], [1500, 12, '晚安，早点睡。'])
  assert.equal(usedToday({ file: ledger, now: NOW }), 12)
  assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith('.opus')).length, 0) // 临时文件不留
})

test('synthesize：额度不够在调用前拒绝；MiniMax 明确报错退回预留、错误里没有 key；没拿到回应时预留不退', async () => {
  const dir = tmp()
  const ledger = path.join(dir, 'voice-usage.json')
  const base = { cfg: VCFG, run: fakeFfmpeg().run, key: FAKE_KEY, ledger, tmpDir: dir, now: NOW }
  // 预算 100：一句 60 个汉字估算 120，直接拒绝，不调 MiniMax
  const mm = fakeMiniMax()
  await assert.rejects(synthesize('好'.repeat(60), { ...base, fetch: mm.fetch }), (e) => /额度不够/.test(e.message) && e.budget === true)
  assert.equal(mm.calls.length, 0)
  // 明确报错：退回预留
  const bad = fakeMiniMax({ status: 1004 })
  await assert.rejects(synthesize('你好', { ...base, fetch: bad.fetch }), (e) => /1004/.test(e.message) && !e.message.includes(FAKE_KEY))
  assert.equal(usedToday({ file: ledger, now: NOW }), 0)
  // 网络错误（服务端可能已扣费）：保留估算
  await assert.rejects(synthesize('你好', { ...base, fetch: async () => { throw new TypeError('fetch failed') } }), /MiniMax 合成失败：fetch failed/)
  assert.equal(usedToday({ file: ledger, now: NOW }), estimateBilled('你好'))
  // 请求肯定没发出去（DNS 失败、连不上）：退回预留
  for (const code of ['ENOTFOUND', 'ECONNREFUSED']) {
    await assert.rejects(synthesize('你好', { ...base, fetch: async () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) }) } }), /fetch failed/)
    assert.equal(usedToday({ file: ledger, now: NOW }), estimateBilled('你好'))
  }
  // 没有 key：直接报错，不记账
  await assert.rejects(synthesize('你好', { ...base, key: null, fetch: mm.fetch }), /没有 MiniMax key/)
  // 配置关闭
  await assert.rejects(synthesize('你好', { ...base, cfg: { ...VCFG, enabled: false }, fetch: mm.fetch }), /配置里关闭/)
  // ffmpeg 失败：已计费照记
  const okMm = fakeMiniMax({ usage: 4 })
  await assert.rejects(synthesize('你好', { ...base, fetch: okMm.fetch, run: async () => { throw new Error('libopus missing') } }), /opus 转换失败/)
  assert.equal(usedToday({ file: ledger, now: NOW }), estimateBilled('你好') + 4)
})

test('额度：dailyBillableBudget 为 0 / 没配时一律不合成（不是不限）；budgetLeft 要够念一条最长的', () => {
  const file = path.join(tmp(), 'v.json')
  for (const budget of [0, null, -1]) assert.throws(() => reserve(2, { budget, file, now: NOW }), (e) => e.budget === true && /额度是 0/.test(e.message))
  assert.equal(usedToday({ file, now: NOW }), 0)
  assert.equal(budgetLeft({ ...VCFG, dailyBillableBudget: 0 }, { file, now: NOW }), false)
  assert.equal(budgetLeft({ ...VCFG, maxChars: 50, dailyBillableBudget: 100 }, { file, now: NOW }), true)
  reserve(1, { budget: 100, file, now: NOW })
  assert.equal(budgetLeft({ ...VCFG, maxChars: 50, dailyBillableBudget: 100 }, { file, now: NOW }), false)
})

test('账本只留最近 14 天', async () => {
  const dir = tmp()
  const ledger = path.join(dir, 'voice-usage.json')
  fs.writeFileSync(ledger, JSON.stringify({ days: { '2026-11-01': { billed: 5, count: 1 }, '2026-12-13': { billed: 7, count: 1 } } }))
  await synthesize('嗨', { cfg: VCFG, fetch: fakeMiniMax({ usage: 2 }).fetch, run: fakeFfmpeg().run, key: FAKE_KEY, ledger, tmpDir: dir, now: NOW })
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(ledger, 'utf8')).days).sort(), ['2026-12-13', '2026-12-14'])
})

test('voiceStatusLine：音色、开关、今日用量 / 预算', () => {
  const dir = tmp()
  const file = path.join(dir, 'v.json')
  fs.writeFileSync(file, JSON.stringify({ days: { '2026-12-14': { billed: 42, count: 2 } } }))
  const line = voiceStatusLine({ cfg: VCFG, st: { voiceOff: false }, now: NOW, file, keyOk: true })
  assert.match(line, /minimax Chinese \(Mandarin\)_Warm_Bestie（speech-2\.8-hd），开，主动消息配语音，今日计费 42\/100 字符，key 存在/)
  assert.match(voiceStatusLine({ cfg: VCFG, st: { voiceOff: true }, now: NOW, file }), /已关/)
  assert.match(voiceStatusLine({ cfg: { ...VCFG, enabled: false }, st: {}, now: NOW, file }), /配置里关闭/)
  assert.equal(voiceStatusLine({ cfg: null, st: {}, now: NOW, file }), 'Companion 语音：未配置（config.companion.voice）')
})

test('her voice say --dry：只合成写到 tmp/voice-test.opus，不发送；不带 --dry 走发送', async () => {
  const dir = tmp()
  const out = []
  const synth = async (t) => ({ opus: Buffer.from('opus'), durationMs: 2100, billed: 8, text: t })
  let sent = null
  assert.equal(await voiceCommand(['say', '你好', '--dry'], { out: (s) => out.push(s), synth, send: async () => { throw new Error('不该发') }, tmpDir: dir }), 0)
  assert.equal(fs.readFileSync(path.join(dir, 'voice-test.opus'), 'utf8'), 'opus')
  assert.match(out[0], /没有发送.*2\.1s.*计费 8/)
  await voiceCommand(['say', '你', '好'], { out: (s) => out.push(s), synth, send: async (buf, ms, o) => { sent = { buf, ms, o }; return { message_id: 'om_v' } } })
  assert.deepEqual([sent.buf.toString(), sent.ms, sent.o.replyTo], ['opus', 2100, null])
  assert.match(out[1], /om_v/)
  await assert.rejects(voiceCommand(['say']), /用法/)
  // --dry-run 也是 dry；拼错的参数直接报错，不会落成真发送
  const never = async () => { throw new Error('不该发') }
  await voiceCommand(['say', '--dry-run', '晚安'], { out: (s) => out.push(s), synth, send: never, tmpDir: dir })
  assert.match(out.at(-1), /没有发送.*念的是：晚安$/)
  let synthCalls = 0
  await assert.rejects(voiceCommand(['say', '--dryrun', '晚安'], { synth: async () => { synthCalls++ }, send: never }), /不认识的参数 --dryrun/)
  assert.equal(synthCalls, 0)
})

// ---------------- 飞书 ----------------
test('sendAudio：上传 opus 带 duration，私信 / 回复到话题都是 msg_type audio；uuid 按目标 + 音频内容（mock fetch）', async () => {
  fs.mkdirSync(path.dirname(TOKEN_CACHE), { recursive: true })
  fs.writeFileSync(TOKEN_CACHE, JSON.stringify({ appId: config.feishu.appId, token: 'test-token', expiresAt: Date.now() + 3600000 }))
  const calls = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const u = new URL(url)
    const form = init.body instanceof FormData ? Object.fromEntries([...init.body.entries()].map(([k, v]) => [k, typeof v === 'string' ? v : `<blob ${v.name}>`])) : null
    calls.push({ path: u.pathname, query: u.search, form, body: form ? null : JSON.parse(init.body) })
    return new Response(JSON.stringify({ code: 0, data: u.pathname.endsWith('/files') ? { file_key: 'file_a' } : { message_id: 'om_audio' } }), { status: 200 })
  }
  try {
    const buf = Buffer.from('OggS')
    const r = await sendAudio(buf, 2345.6)
    assert.equal(r.message_id, 'om_audio')
    assert.deepEqual(calls[0].form, { file_type: 'opus', file_name: 'companion.opus', duration: '2346', file: '<blob companion.opus>' })
    assert.deepEqual([calls[1].path, calls[1].query, calls[1].body.receive_id, calls[1].body.msg_type, JSON.parse(calls[1].body.content)],
      ['/open-apis/im/v1/messages', '?receive_id_type=open_id', config.feishu.userOpenId, 'audio', { file_key: 'file_a' }])
    assert.equal(calls[1].body.uuid, audioUuid(config.feishu.userOpenId, buf))
    await sendAudio(buf, 1000, { replyTo: 'om_q', inThread: true })
    assert.deepEqual([calls[3].path, calls[3].body.msg_type, calls[3].body.reply_in_thread, calls[3].body.uuid], ['/open-apis/im/v1/messages/om_q/reply', 'audio', true, audioUuid('om_q', buf)])
    assert.notEqual(audioUuid('om_q', buf), audioUuid('om_q', Buffer.from('other')))
    await assert.rejects(sendAudio(Buffer.alloc(0), 1), /空音频/)
  } finally { globalThis.fetch = realFetch }
})

// ---------------- 主动消息 ----------------
function mkBrain() {
  const root = tmp('her-voice-brain-')
  fs.mkdirSync(path.join(root, 'companion'), { recursive: true })
  fs.writeFileSync(path.join(root, 'companion', 'card.json'), JSON.stringify({ name: 'Companion', personality: '直接', extensions: { her: { proactivity: { triggers: ['熬夜'] } } } }))
  return root
}
// 主动关心 = 主动引擎只跑 activity 来源一轮（her run companion 的同一条路）
function evalDeps({ decision, voiceCfg = {}, sendVoice, stateFile = path.join(tmp(), 'st.json') } = {}) {
  const sent = { feishu: [], mail: [], voice: [] }
  const lst = { paused: false, voiceOff: false }
  const cfg = { ...config.companion, proactive: { ...config.companion.proactive }, mail: { ...config.companion.mail, enabled: true }, voice: { ...VCFG, ...voiceCfg } }
  return {
    sent, stateFile, lst,
    deps: {
      cfg: { ...config.gate, quietHours: '23:00-09:00' }, companionCfg: cfg, stateFile, decisionsFile: path.join(tmp(), 'd.jsonl'), feedbackFile: path.join(tmp(), 'f.jsonl'), root: mkBrain(),
      sources: { activity: pollActivity }, companionState: () => lst,
      signals: async () => ({ activity: summarizeActivity([], new Date()), recent: {}, activeRecently: false, journal: '', lastInteraction: {} }),
      ask: async () => decision,
      sendFeishu: async (title, text) => { sent.feishu.push({ title, text }) },
      sendMail: async (d) => { sent.mail.push(d); return { messageId: '<m@x>' } },
      sendVoice: sendVoice || (async (text, o) => { sent.voice.push({ text, o }); return { durationMs: 3000, billed: 30 } }),
      note: async () => {},
    },
  }
}
const evaluate = async ({ now, deps }) => (await runCycle({ now, only: ['activity'], force: true, deps })).care
const yes = (channel = 'feishu') => ({ send: true, channel, subject: 's', text: '你今天三点才睡，今晚早点。', reason: '12-14 03:02 还在提交' })

test('主动消息（飞书）：卡片发出后再配一条语音（回复到那张卡片）；语音失败不影响结果、不退名额', async () => {
  const x = evalDeps({ decision: yes() })
  x.deps.sendFeishu = async (title, text) => { x.sent.feishu.push({ title, text }); return ['om_card1', 'om_card2'] }
  const r = await evaluate({ now: new Date('2026-12-14T15:00:00+08:00'), deps: x.deps })
  assert.equal(r.sent, true)
  assert.equal(r.voice, 'sent')
  assert.deepEqual([x.sent.feishu.length, x.sent.voice.length], [1, 1])
  assert.equal(x.sent.voice[0].text, '你今天三点才睡，今晚早点。')
  assert.match(x.sent.voice[0].o.uuidSalt, /^proactive-/)
  assert.equal(x.sent.voice[0].o.replyTo, 'om_card1')

  const f = evalDeps({ decision: yes(), sendVoice: async () => { throw Object.assign(new Error('今天的语音额度不够了'), { budget: true }) } })
  const rf = await evaluate({ now: new Date('2026-12-14T15:00:00+08:00'), deps: f.deps })
  assert.deepEqual([rf.sent, rf.voice, f.sent.feishu.length], [true, 'failed', 1])
  assert.equal(loadGateState(f.stateFile).sent.filter((x) => x.kind === 'care').length, 1) // 名额照算，没有退回
})

test('主动消息：邮件不配语音；/companion voice off、配置 proactive=false、语音总开关关时都不配', async () => {
  const m = evalDeps({ decision: yes('email') })
  await evaluate({ now: new Date('2026-12-14T15:00:00+08:00'), deps: m.deps })
  assert.deepEqual([m.sent.mail.length, m.sent.voice.length], [1, 0])
  const off = evalDeps({ decision: yes() })
  off.lst.voiceOff = true
  await evaluate({ now: new Date('2026-12-14T15:00:00+08:00'), deps: off.deps })
  assert.deepEqual([off.sent.feishu.length, off.sent.voice.length], [1, 0])
  for (const voiceCfg of [{ proactive: false }, { enabled: false }]) {
    const n = evalDeps({ decision: yes(), voiceCfg })
    await evaluate({ now: new Date('2026-12-14T15:00:00+08:00'), deps: n.deps })
    assert.deepEqual([n.sent.feishu.length, n.sent.voice.length], [1, 0])
  }
})

// ---------------- companion_speak ----------------
test('companion_speak：只在 HER_VOICE_TOOLS=1 时暴露；写一行请求到 outbox（已清理成口语）；每次运行最多一条；不在飞书会话里不写；含密钥拒绝', async () => {
  assert.ok(!activeTools({ HER_COMPANION_TOOLS: '1' }).some((t) => t.name === 'companion_speak'))
  assert.ok(activeTools({ HER_VOICE_TOOLS: '1' }).some((t) => t.name === 'companion_speak'))
  assert.ok(!activeTools({ HER_VOICE_TOOLS: '1', HER_MCP_TOOLS: 'brain_search' }).some((t) => t.name === 'companion_speak'))
  const outbox = tmp()
  const env = { HER_CHAT_OUTBOX: outbox }
  const r = await callTool('companion_speak', { text: '**晚安**，[看这个](https://x.com)' }, { env })
  assert.match(r, /合成语音/)
  const lines = fs.readFileSync(path.join(outbox, SPEAK_EVENTS), 'utf8').trim().split('\n')
  assert.equal(lines.length, 1)
  assert.equal(JSON.parse(lines[0]).text, '晚安，看这个')
  assert.match(await callTool('companion_speak', { text: '再说一句' }, { env }), /最多一条/)
  assert.equal(fs.readFileSync(path.join(outbox, SPEAK_EVENTS), 'utf8').trim().split('\n').length, 1)
  assert.match(await callTool('companion_speak', { text: '你好' }, { env: {} }), /只有在飞书私聊会话里/)
  await assert.rejects(async () => callTool('companion_speak', { text: '```\ncode\n```' }, { env: { HER_CHAT_OUTBOX: tmp() } }), /没有能念的内容/)
  await assert.rejects(async () => callTool('companion_speak', { text: 'token: ghp_abcdef' + 'x'.repeat(24) }, { env: { HER_CHAT_OUTBOX: tmp() } }), /密钥/)
})

test('speakGuide：用法、上限、不念的内容', () => {
  const g = speakGuide(300)
  assert.match(g, /companion_speak/)
  assert.match(g, /说给我听/)
  assert.match(g, /≤ 300 字/)
  assert.match(g, /绝不念：工作清单、代码、待办/)
})

// ---------------- 守护进程 ----------------
const OWNER = 'ou_owner'
const ev = (o) => ({ chat_id: 'oc_1', chat_type: 'p2p', content: 'hi', create_time: String(Date.now()), message_id: 'om_1', message_type: 'text', sender_id: OWNER, sender_type: 'user', ...o })
function recIO({ speakFails = false } = {}) {
  const out = []
  const md = (card) => card.body.elements[0].content
  return {
    out,
    reply: async (id, title, text, template, o = {}) => { out.push({ action: 'reply', id, title, md: text, inThread: !!o.inThread }); return ['om_r'] },
    send: async (title, text) => { out.push({ action: 'send', title, md: text }) },
    replyCard: async (id, card) => { out.push({ action: 'card', id, title: card.header.title.content, md: md(card) }); return { message_id: `om_card_${id}`, root_id: id, thread_id: `omt_${id}` } },
    patchCard: async (cardId, card) => { out.push({ action: 'patch', cardId, title: card.header.title.content, md: md(card) }) },
    attach: async () => {},
    speak: async (id, text) => { out.push({ action: 'speak', id, text }); if (speakFails) throw new Error('今天的语音额度不够了'); return { durationMs: 2000, billed: 20 } },
    react: async () => 'r1',
    unreact: async () => {},
  }
}
const okRes = (text) => ({ sawInit: true, sessionId: 'sess-1', lastText: text, elapsedMs: 1000, stopReason: null, result: { text, isError: false, subtype: 'success', costUsd: 0.1, errors: [] } })
function mkDaemon({ io = recIO(), voiceOnNow = true, speakText = '晚安，早点睡。' } = {}) {
  const dir = tmp()
  const runs = []
  const personaCalls = []
  let voiceOff = !voiceOnNow
  const companion = {
    persona: (o = {}) => { personaCalls.push(o); return '# 你是 AI 伙伴' },
    sign: (t) => `Companion · ${t}`,
    iconKey: async () => null,
    control: async () => 'ok',
    statusLine: () => `Companion：主动消息今日 0/3\nCompanion 语音：minimax X，${voiceOff ? '已关' : '开'}`,
    brainEnv: { HER_COMPANION_TOOLS: '1' },
    voice: { on: () => !voiceOff, set: (on) => { voiceOff = !on; return on ? '好，我可以开口了。' : '好，我先不出声了。' } },
  }
  const runFn = (opts) => {
    runs.push(opts)
    const p = Promise.resolve().then(async () => {
      if (speakText) await callTool('companion_speak', { text: speakText }, { env: { HER_CHAT_OUTBOX: opts.env.HER_CHAT_OUTBOX } })
      return okRes('晚安 用户')
    })
    return { promise: p, stop() {}, pid: 1 }
  }
  const d = new ChatDaemon({ io, cfg: { ...config.chat, ownerOpenId: OWNER, cwd: dir, effort: null, effortTrial: null }, stateFile: path.join(dir, 'state.json'), runFn, contextFn: () => '', handoffFn: async () => null, projectsRoot: dir, mcpConfig: false, catchUp: false, companion })
  return { d, io, runs, personaCalls, dir }
}
const waitFor = async (fn) => { for (let i = 0; i < 50 && !fn(); i++) await flush() }

test('守护进程：会话里 companion_speak → 文字结果卡片之后，语音回复到同一条消息；人格提示带说话规则', async () => {
  const { d, io, personaCalls } = mkDaemon()
  await d.handleEvent(ev({ message_id: 'om_a', content: '说给我听：晚安' }))
  await waitFor(() => io.out.some((o) => o.action === 'speak'))
  const sp = io.out.findIndex((o) => o.action === 'speak')
  assert.ok(sp >= 0)
  assert.deepEqual([io.out[sp].id, io.out[sp].text], ['om_a', '晚安，早点睡。'])
  const resultPatch = io.out.findIndex((o) => o.action === 'patch' && o.md.includes('晚安 用户'))
  assert.ok(resultPatch >= 0 && resultPatch < sp, '先发文字结果再发语音')
  assert.deepEqual(personaCalls.at(-1), { voice: true })
})

test('守护进程：语音关着时不开 companion_speak、不发语音；语音失败在话题里说一句', async () => {
  const off = mkDaemon({ voiceOnNow: false })
  await off.d.handleEvent(ev({ message_id: 'om_b', content: '说给我听' }))
  await waitFor(() => off.io.out.some((o) => o.action === 'patch' && o.md.includes('晚安 用户')))
  await flush()
  assert.equal(off.io.out.some((o) => o.action === 'speak'), false)
  assert.deepEqual(off.personaCalls.at(-1), { voice: false })

  const bad = mkDaemon({ io: recIO({ speakFails: true }) })
  await bad.d.handleEvent(ev({ message_id: 'om_c', content: '说给我听' }))
  await waitFor(() => bad.io.out.some((o) => o.action === 'reply' && /语音没发出去/.test(o.title)))
  const r = bad.io.out.find((o) => o.action === 'reply' && /语音没发出去/.test(o.title))
  assert.match(r.md, /额度不够/)
  assert.equal(r.inThread, true)
})

test('守护进程：MCP 配置在语音开着时给 brain 带 HER_VOICE_TOOLS=1', () => {
  const dir = tmp()
  const d = new ChatDaemon({ io: recIO(), cfg: { ...config.chat, ownerOpenId: OWNER, cwd: dir }, stateFile: path.join(dir, 'chat', 'state.json'), runFn: () => ({ promise: Promise.resolve(okRes('x')), stop() {}, pid: 1 }), contextFn: () => '', handoffFn: async () => null, projectsRoot: dir, mcpConfig: true, catchUp: false })
  const on = JSON.parse(fs.readFileSync(mcpConfigPath(d, {}, { voice: true }), 'utf8')).mcpServers.brain.env
  const off = JSON.parse(fs.readFileSync(mcpConfigPath(d, {}), 'utf8')).mcpServers.brain.env
  assert.equal(on.HER_VOICE_TOOLS, '1')
  assert.equal(off.HER_VOICE_TOOLS, undefined)
})

test('守护进程：用户 发语音消息 → 固定回复让他打字，不交给 claude；话题里的语音回复在话题里', async () => {
  const { d, io, runs } = mkDaemon()
  assert.equal(await d.handleEvent(ev({ message_id: 'om_v', message_type: 'audio', content: '<audio key="file_x" duration="3s"/>' })), 'audio')
  assert.equal(runs.length, 0)
  assert.deepEqual([io.out[0].action, io.out[0].md, io.out[0].inThread], ['reply', AUDIO_REPLY, false])
  await d.handleEvent(ev({ message_id: 'om_v2', message_type: 'audio', content: '<audio key="file_y" duration="2s"/>', root_id: 'om_a', thread_id: 'omt_om_a' }))
  assert.equal(io.out.at(-1).inThread, true)
  assert.equal(runs.length, 0)
})

test('守护进程：运行中关了语音（/companion voice off）或被 /stop、退出终止时，companion_speak 的语音不再合成', async () => {
  const late = mkDaemon()
  let n = 0
  late.d.companion.voice.on = () => n++ === 0 // 开跑时开着，跑完时已关
  await late.d.handleEvent(ev({ message_id: 'om_l', content: '说给我听' }))
  await waitFor(() => late.io.out.some((o) => o.action === 'patch' && o.md.includes('晚安 用户')))
  await flush()
  assert.equal(late.io.out.some((o) => o.action === 'speak'), false)
  assert.ok(n >= 2)

  const stopped = mkDaemon()
  const runFn = stopped.d.runFn
  stopped.d.runFn = (opts) => { const h = runFn(opts); return { ...h, promise: h.promise.then((r) => ({ ...r, stopReason: 'stopped', result: null })) } }
  await stopped.d.handleEvent(ev({ message_id: 'om_s', content: '说给我听' }))
  await waitFor(() => stopped.io.out.some((o) => o.action === 'patch' && /终止/.test(o.md)))
  await flush()
  assert.equal(stopped.io.out.some((o) => o.action === 'speak'), false)
})

test('守护进程：回复 Companion 的语音消息开新话题时，父消息取它回复的那张卡片（话题根），不把 file_key 当推送内容', async () => {
  const io = recIO()
  const msgs = {
    om_voice: { message_id: 'om_voice', msg_type: 'audio', content: '{"file_key":"file_v","duration":3000}', sender: { id: config.feishu.appId, sender_type: 'app' } },
    om_card: { message_id: 'om_card', msg_type: 'interactive', content: '<card title="Companion">你今天三点才睡，今晚早点。</card>', sender: { id: config.feishu.appId, sender_type: 'app' } },
  }
  io.fetchMessage = async (id) => msgs[id] || null
  const { d, runs } = mkDaemon({ io, speakText: '' })
  await d.handleEvent(ev({ message_id: 'om_r1', content: '好呀', reply_to: 'om_voice', root_id: 'om_card' }))
  await waitFor(() => runs.length > 0)
  assert.match(runs[0].prompt, /你今天三点才睡/)
  assert.ok(!runs[0].prompt.includes('file_v'))
})

test('守护进程守卫与环境：会话不能碰 MiniMax key / 接口、不能跑 her voice；MINIMAX_API_KEY 不传给 claude', () => {
  const bash = (command) => guardDecision({ tool_name: 'Bash', tool_input: { command } })
  for (const c of ['security find-generic-password -s her.minimax -a api-key -w', 'echo $MINIMAX_API_KEY', 'curl https://api.minimaxi.com/v1/t2a_v2', 'her voice say "hi"', '~/her/bin/her voice say hi']) {
    assert.match(bash(c)?.hookSpecificOutput?.permissionDecisionReason || '', /companion_speak/, c)
  }
  assert.equal(bash('her status'), null)
  assert.match(bash('security find-generic-password -s her.gmail').hookSpecificOutput.permissionDecisionReason, /存草稿/)
  const env = chatEnv({ PATH: '/bin', MINIMAX_API_KEY: FAKE_KEY, ANTHROPIC_API_KEY: 'keep' })
  assert.deepEqual([env.MINIMAX_API_KEY, env.ANTHROPIC_API_KEY], [undefined, 'keep'])
})

test('/companion voice on|off 切换运行时开关；/companion voice 看状态', async () => {
  const { d, io } = mkDaemon()
  await d.handleEvent(ev({ message_id: 'om_1', content: '/companion voice off' }))
  assert.deepEqual([io.out.at(-1).title, io.out.at(-1).md], ['Companion · 语音已关闭', '好，我先不出声了。'])
  await d.handleEvent(ev({ message_id: 'om_2', content: '/companion voice' }))
  assert.match(io.out.at(-1).md, /Companion 语音：minimax X，已关/)
  await d.handleEvent(ev({ message_id: 'om_3', content: '/companion voice on' }))
  assert.equal(io.out.at(-1).title, 'Companion · 语音已打开')
})

test('setVoice：写 Companion 状态的 voiceOff（不改 config.json）', () => {
  const stateFile = path.join(tmp(), 'st.json')
  assert.match(setVoice(false, { stateFile, cfg: VCFG }), /我先不出声/)
  assert.equal(loadCompanionState(stateFile).voiceOff, true)
  assert.match(setVoice(true, { stateFile, cfg: VCFG }), /可以开口/)
  assert.equal(loadCompanionState(stateFile).voiceOff, false)
  assert.match(setVoice(true, { stateFile, cfg: { ...VCFG, enabled: false } }), /配置里是关着的/)
})

test('百炼合成采用 HTTPS 下载且不带 key，WAV 占位长度按真实 PCM 计时',async()=>{
  const dir=tmp(), ff=fakeFfmpeg(), ledger=path.join(dir,'usage.json')
  const wav=Buffer.alloc(44+48000)
  wav.write('RIFF');wav.write('WAVEfmt ',8);wav.writeUInt32LE(16,16)
  wav.writeUInt32LE(48000,28);wav.write('data',36);wav.writeUInt32LE(0x7fffffff,40)
  const requests=[]
  const fetch=async(url,init)=>{
    requests.push({url,init})
    if (init.method==='POST') return Response.json({usage:{characters:6},output:{audio:{url:'http://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/file.wav'}}})
    return new Response(wav)
  }
  const r=await synthesize('听见了',{fetch,key:FAKE_KEY,ledger,run:ff.run,tmpDir:dir})
  assert.equal(JSON.parse(requests[0].init.body).model,'qwen3-tts-flash')
  assert.equal(requests[1].url.protocol,'https:')
  assert.equal(requests[1].init.headers,undefined)
  assert.equal(requests[1].init.redirect,'error')
  assert.equal(r.durationMs,1000)
  assert.equal(ff.calls[0].args[5],'wav')
  assert.equal(usedToday({file:ledger}),6)
})
test('百炼拒绝下载第三方签名地址，明确拒绝退回合成预留',async()=>{
  const ledger=path.join(tmp(),'ledger')
  await assert.rejects(synthesize('你好',{ledger,key:FAKE_KEY,fetch:async()=>new Response(null,{status:403})}),/403/)
  assert.equal(usedToday({file:ledger}),0)
  let count=0
  await assert.rejects(synthesize('你好',{ledger,key:FAKE_KEY,fetch:async()=>{
    count++
    return Response.json({usage:{characters:4},output:{audio:{url:'https://example.org/f.wav?token=secret'}}})
  }}),/下载失败/)
  assert.equal(count,1)
  assert.equal(usedToday({file:ledger}),4)
})
test('普通语音用百炼转写，执行会话不继承语音密钥',async()=>{
  const {recognize}=await import('../src/infrastructure/models/bailian-audio.mjs')
  const text=await recognize(Buffer.from('wav'),{key:FAKE_KEY,fetch:async(url,opts)=>{
    const body=JSON.parse(opts.body)
    assert.equal(body.model,'qwen3-asr-flash')
    assert.match(body.messages[0].content[0].input_audio.data,/^data:audio\/wav;base64,/)
    return Response.json({choices:[{message:{content:'听见了'}}]})
  }})
  assert.equal(text,'听见了')
  assert.deepEqual(chatEnv({DOUBAO_API_KEY:'1',BAILIAN_API_KEY:'2',DASHSCOPE_API_KEY:'3',PATH:'/bin'}),{PATH:'/bin'})
})
