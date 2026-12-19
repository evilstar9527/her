import '../scripts/test-env.mjs' // 必须第一个：隔离 HER_HOME / HER_BRAIN
// 飞书私聊提速：流式卡片（节流、终态优先）、/effort、运行耗时记录、mcp-bridge 工具目录与 MCP 配置
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { config } from '../src/infrastructure/config.mjs'
import { buildPrompt, progressCard, toolLabel, phaseLabel, tailOf, parseCommand, SESSION_PREFIX } from '../src/tasks/thread-state.mjs'
import { createStreamParser, chatClaudeArgs, runClaude, chatEnv, mcpConfigFor, writeMcpConfig } from '../src/tools/work/runner.mjs'
import { ChatDaemon } from '../src/core/daemon.mjs'
import { effortOf, trialActive } from '../src/tasks/run-session.mjs'
import { readRuns, summarize, formatStats, chatStats, median } from '../src/infrastructure/observability/stats.mjs'
import { renderCatalog, leafNodes, signature, chatMcpBridge, fetchNodes, tbServer, FAIL_RETRY_MS } from '../src/tools/work/mcpbridge.mjs'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const FAKE = path.join(ROOT, 'scripts', 'fake-claude.mjs')
const OWNER = 'ou_owner'
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'her-speed-'))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const flush = async (n = 5) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)) }
const ev = (o) => ({ chat_id: 'oc_1', chat_type: 'p2p', content: 'hi', create_time: String(Date.now()), message_id: 'om_1', message_type: 'text', sender_id: OWNER, sender_type: 'user', ...o })
const inThread = (root, o) => ev({ root_id: root, thread_id: `omt_${root}`, ...o })

function recIO({ patchDelay = 0 } = {}) {
  const out = []
  let n = 0
  let inflight = 0
  const md = (card) => card.body.elements[0].content
  const io = {
    out, maxInflight: 0,
    reply: async (id, title, text, template, o = {}) => { out.push({ action: 'reply', id, title, md: text, template, inThread: !!o.inThread }); return [`om_r${++n}`] },
    send: async () => {},
    replyCard: async (id, card) => { out.push({ action: 'card', id, title: card.header.title.content, md: md(card) }); return { message_id: `om_card_${id}`, root_id: id, thread_id: `omt_${id}` } },
    patchCard: async (cardId, card) => {
      inflight++; io.maxInflight = Math.max(io.maxInflight, inflight)
      const at = Date.now()
      if (patchDelay) await sleep(patchDelay)
      inflight--
      out.push({ action: 'patch', cardId, at, title: card.header.title.content, md: md(card), template: card.header.template })
    },
    attach: async () => {}, react: async () => `r${++n}`, unreact: async () => {},
  }
  return io
}
const patches = (io, id) => io.out.filter((o) => o.action === 'patch' && o.cardId === `om_card_${id}`)

// 假 runner：按脚本调用 onUpdate（用真实的 stream-json 解析器喂事件），最后给结果
function streamRunner(script) {
  const calls = []
  const runFn = (opts) => {
    const p = createStreamParser()
    const call = { opts }
    calls.push(call)
    const promise = (async () => {
      for (const step of script) {
        if (typeof step === 'number') { await sleep(step); continue }
        const j = p.feed(JSON.stringify(step))
        if (j) opts.onUpdate(p.state, j)
      }
      return { ...p.state, sawInit: true, sessionId: 'sess-s', elapsedMs: 1234, firstTextMs: 100, stopReason: null, result: { text: '最终答案', isError: false, subtype: 'success', costUsd: 0.05, numTurns: 2, errors: [] } }
    })()
    return { promise, stop() {}, pid: 1 }
  }
  return { runFn, calls }
}
const delta = (text) => ({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } })
const se = (event) => ({ type: 'stream_event', parent_tool_use_id: null, event })

function mkDaemon(o = {}) {
  const dir = o.dir || tmp()
  const io = o.io || recIO()
  const d = new ChatDaemon({
    io, cfg: { ...config.chat, ownerOpenId: OWNER, cwd: dir, effortTrial: null, ...o.cfg }, stateFile: path.join(dir, 'state.json'), runFn: o.runFn,
    contextFn: () => '', handoffFn: async () => null, projectsRoot: path.join(dir, 'projects'), mcpConfig: o.mcpConfig ?? false, catchUp: false, mcpBridge: o.mcpBridge ?? null,
  })
  return { d, io, dir }
}

// ---------------- 流式解析 ----------------
test('stream-json 部分消息：正文增量拼成 liveText（新消息开始时清空），phase / 工具 / tb_call 路径，首字时间；子代理的不算', () => {
  let t = 1000
  const p = createStreamParser({ now: () => t })
  p.feed(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's', mcp_servers: [] }))
  p.feed(JSON.stringify(se({ type: 'message_start', message: {} })))
  assert.equal(p.state.phase, 'thinking')
  p.feed(JSON.stringify(se({ type: 'content_block_start', index: 0, content_block: { type: 'thinking' } })))
  assert.equal(phaseLabel(p.state), '思考中…')
  p.feed(JSON.stringify(se({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } })))
  t = 1500
  p.feed(JSON.stringify(delta('我查')))
  t = 1700
  p.feed(JSON.stringify(delta('一下')))
  assert.equal(p.state.liveText, '我查一下')
  assert.equal(p.state.firstTextAt, 1500)
  assert.equal(phaseLabel(p.state), '')
  p.feed(JSON.stringify(se({ type: 'content_block_start', index: 2, content_block: { type: 'tool_use', name: 'mcp__tb__tb_call' } })))
  assert.equal(phaseLabel(p.state), '在找工具…') // 参数还没到
  p.feed(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'mcp__tb__tb_call', input: { path: 'github/list_pull_requests', args: {} } }] } }))
  assert.equal(phaseLabel(p.state), '在调 github…')
  assert.equal(p.state.toolCalls, 1)
  p.feed(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result' }] } }))
  assert.equal(phaseLabel(p.state), '思考中…')
  p.feed(JSON.stringify({ ...delta('子代理的字'), parent_tool_use_id: 'toolu_1' }))
  assert.equal(p.state.liveText, '我查一下')
  p.feed(JSON.stringify(se({ type: 'message_start', message: {} })))
  assert.equal(p.state.liveText, '')
  p.feed(JSON.stringify(delta('结论')))
  assert.equal(p.state.liveText, '结论')
  assert.equal(p.state.firstTextAt, 1500)
})

test('状态文案与尾部截断', () => {
  assert.equal(toolLabel('mcp__brain__brain_search'), '在查 brain…')
  assert.equal(toolLabel('mcp__tb__tb_call', 'mcp/cua-driver/list_apps'), '在调 cua-driver…')
  assert.equal(toolLabel('mcp__tb__tb_search'), '在找工具…')
  assert.equal(toolLabel('Bash'), '在跑命令…')
  assert.equal(toolLabel('Grep'), '在看文件…')
  assert.equal(toolLabel('mcp__figma__get_metadata'), '在调 figma…')
  assert.equal(toolLabel('Weird'), '在用 Weird…')
  assert.equal(phaseLabel(null), '启动中…')
  assert.equal(tailOf('短'), '短')
  const t = tailOf('a'.repeat(50) + '\n```js\n' + 'b'.repeat(5), 20)
  assert.ok(t.startsWith('…'))
  assert.ok(t.endsWith('\n```')) // 截出来的代码块补上闭合
  const card = progressCard({}, { running: true, startedAt: 0, now: 1000, info: { phase: 'tool', phaseTool: 'mcp__brain__brain_read', liveText: '先说结论' }, effort: 'low' })
  assert.match(card.md, /^先说结论\n\n<font color='grey'>在查 brain…<\/font>\n\n<font color='grey'>effort low · 发 \/stop 可终止<\/font>$/)
  assert.match(progressCard({}, { running: true, startedAt: 0, now: 1000, info: null }).md, /启动中…/)
})

// ---------------- 流式卡片 ----------------
test('流式卡片：边生成边更新，两次 PATCH 至少间隔 streamIntervalMs；只显示尾部；结果最后到、之后不再有流式更新', async () => {
  const script = [se({ type: 'message_start', message: {} }), se({ type: 'content_block_start', index: 0, content_block: { type: 'text' } })]
  for (let i = 0; i < 40; i++) script.push(delta(`第${i}段。`), 10)
  const { runFn } = streamRunner(script)
  const { d, io } = mkDaemon({ runFn, cfg: { streamIntervalMs: 100, streamTailChars: 30, effort: 'medium' } })
  await d.handleEvent(ev({ message_id: 'om_s' }))
  await d.idle()
  await sleep(250) // 结果之后不应再有任何更新
  const ps = patches(io, 'om_s')
  const live = ps.filter((p) => p.template === 'blue')
  const fin = ps.at(-1)
  assert.ok(live.length >= 2 && live.length <= 7, `流式更新 ${live.length} 次`)
  for (let i = 1; i < live.length; i++) assert.ok(live[i].at - live[i - 1].at >= 95, `间隔 ${live[i].at - live[i - 1].at}ms`)
  const texts = live.filter((p) => /第\d+段/.test(p.md))
  assert.ok(texts.length >= 2)
  assert.ok(texts.every((p) => p.md.split('\n\n')[0].length <= 31), texts.map((p) => p.md).join(' | ')) // 尾部 30 字（+ 省略号）
  assert.ok(texts.some((p) => p.md.startsWith('…')))
  assert.match(live.at(-1).md, /effort medium/)
  assert.equal(fin.template, 'green')
  assert.match(fin.md, /^最终答案\n\n<font color='grey'>effort medium · 2 轮<\/font>$/)
  assert.equal(ps.filter((p) => p.template === 'green').length, 1)
})

test('流式卡片：PATCH 慢（比间隔长）时不堆积：同一时刻只有一个在飞，结果排在已发出的流式更新之后、不被盖掉', async () => {
  const script = [se({ type: 'message_start', message: {} })]
  for (let i = 0; i < 30; i++) script.push(delta(`字${i}`), 10)
  const { runFn } = streamRunner(script)
  const io = recIO({ patchDelay: 120 })
  const { d } = mkDaemon({ io, runFn, cfg: { streamIntervalMs: 50 } })
  await d.handleEvent(ev({ message_id: 'om_slow' }))
  await d.idle()
  await sleep(200)
  const ps = patches(io, 'om_slow')
  assert.equal(io.maxInflight, 1)
  assert.equal(ps.at(-1).template, 'green')
  assert.ok(ps.filter((p) => p.template === 'blue').length <= 4)
})

test('流式卡片：streamIntervalMs=0 关闭流式（只剩定时刷新和结果）', async () => {
  const { runFn } = streamRunner([se({ type: 'message_start', message: {} }), delta('a'), 20, delta('b')])
  const { d, io } = mkDaemon({ runFn, cfg: { streamIntervalMs: 0 } })
  await d.handleEvent(ev({ message_id: 'om_off' }))
  await d.idle()
  assert.deepEqual(patches(io, 'om_off').map((p) => p.template), ['green'])
})

// ---------------- /effort ----------------
test('/effort：话题里设置只影响本话题之后的运行（--effort 透传、卡片页脚显示）；default 恢复；非法值、顶层发只给说明；运行记录带 effort', async () => {
  const { runFn, calls } = streamRunner([])
  const { d, io, dir } = mkDaemon({ runFn, cfg: { effort: 'medium' } })
  assert.deepEqual(parseCommand('/effort high'), { cmd: 'effort', rest: 'high' })
  await d.handleEvent(ev({ message_id: 'om_t' }))
  await d.idle()
  assert.equal(calls[0].opts.effort, 'medium')
  await d.handleEvent(inThread('om_t', { message_id: 'om_e1', content: '/effort high' }))
  assert.equal(d.thread('om_t').effort, 'high')
  assert.match(io.out.at(-1).md, /effort high/)
  assert.equal(io.out.at(-1).inThread, true)
  await d.handleEvent(inThread('om_t', { message_id: 'om_t2', content: '继续' }))
  await d.idle()
  assert.equal(calls[1].opts.effort, 'high')
  assert.match(patches(io, 'om_t2').at(-1).md, /effort high · 2 轮/)
  await d.handleEvent(ev({ message_id: 'om_other' })) // 别的话题不受影响
  await d.idle()
  assert.equal(calls[2].opts.effort, 'medium')
  await d.handleEvent(inThread('om_t', { message_id: 'om_e2', content: '/effort' }))
  assert.match(io.out.at(-1).md, /本话题：high（本话题设置）/)
  await d.handleEvent(inThread('om_t', { message_id: 'om_e3', content: '/effort turbo' }))
  assert.match(io.out.at(-1).md, /不认识/)
  assert.equal(d.thread('om_t').effort, 'high')
  await d.handleEvent(inThread('om_t', { message_id: 'om_e4', content: '/effort default' }))
  assert.equal(d.thread('om_t').effort, undefined)
  await d.handleEvent(ev({ message_id: 'om_e5', content: '/effort low' })) // 顶层：不改任何话题
  assert.match(io.out.at(-1).md, /默认推理强度：medium/)
  assert.equal(io.out.at(-1).inThread, false)
  assert.equal(Object.values(d.threads).filter((t) => t.effort).length, 0)
  assert.equal(calls.length, 3) // 命令都不排队、不跑 claude
  const runs = readRuns(path.join(dir, 'runs.jsonl'))
  assert.deepEqual(runs.map((r) => r.effort), ['medium', 'high', 'medium'])
  assert.deepEqual(Object.keys(runs[0]).sort(), ['at', 'contextTokens', 'costUsd', 'effort', 'elapsedMs', 'firstTextMs', 'mode', 'ok', 'shownMs', 'stop', 'tb', 'thread', 'toolCalls', 'turns'])
  assert.equal(runs[0].turns, 2)
  assert.equal(effortOf({ effort: 'bogus' }, { effort: 'nope' }), null) // 都不合法：不传 --effort
})

test('运行统计：最近 N 天正常结束的按 effort 分组取中位数；her chat stats 输出', () => {
  const now = Date.UTC(2026, 11, 20)
  const day = 86400000
  const runs = [
    { at: now - 1 * day, effort: 'medium', ok: true, elapsedMs: 8000, firstTextMs: 3000, turns: 2, costUsd: 0.04 },
    { at: now - 2 * day, effort: 'medium', ok: true, elapsedMs: 12000, firstTextMs: 5000, turns: 3, costUsd: 0.06 },
    { at: now - 2 * day, effort: 'medium', ok: false, elapsedMs: 99000 },
    { at: now - 3 * day, effort: 'high', ok: true, elapsedMs: 15000, firstTextMs: 7000, turns: 3, costUsd: 0.08 },
    { at: now - 9 * day, effort: 'high', ok: true, elapsedMs: 1, firstTextMs: 1, turns: 1, costUsd: 0 }, // 超出 7 天
  ]
  assert.equal(median([3, 1, 2]), 2)
  assert.equal(median([4, 1, 2, 3]), 2.5)
  assert.equal(median([null]), null)
  const g = summarize(runs, { now })
  assert.deepEqual(g.map((x) => [x.effort, x.n, x.failed, x.elapsedMs, x.firstTextMs, x.turns]), [['medium', 2, 1, 10000, 4000, 2.5], ['high', 1, 0, 15000, 7000, 3]])
  assert.match(formatStats(g), /effort medium\s+2 次\s+总耗时\s+10\.0s\s+首字\s+4\.0s/)
  const dir = tmp()
  const f = path.join(dir, 'runs.jsonl')
  fs.writeFileSync(f, runs.map((r) => JSON.stringify(r)).join('\n') + '\nnot json\n')
  assert.match(chatStats(['--days', '30'], { file: f, now }), /effort high\s+2 次/)
  assert.throws(() => chatStats(['--weird'], { file: f, now }), /未知参数/)
})

// ---------------- 回答更短 ----------------
test('系统提示：先结论、尽量短；工具目录跟在上下文后面', () => {
  assert.match(SESSION_PREFIX, /先给结论/)
  assert.match(SESSION_PREFIX, /除非 用户 要求，不展开/)
  const { system } = buildPrompt({ text: 'x', msgType: 'text' }, { context: 'CTX', tools: '## 工具目录\n- github' })
  assert.ok(system.indexOf('CTX') < system.indexOf('## 工具目录'))
  assert.doesNotMatch(buildPrompt({ text: 'x', msgType: 'text' }, { context: 'CTX' }).system, /工具目录/)
})

// ---------------- runner ----------------
test('runClaude：总是带 --include-partial-messages，effort 有值时带 --effort；结果有首字时间和流式正文', async () => {
  assert.deepEqual(chatClaudeArgs(null, '', null, { effort: 'low', partial: true }), ['-p', '--output-format', 'stream-json', '--verbose', '--dangerously-skip-permissions', '--include-partial-messages', '--effort', 'low'])
  assert.ok(!chatClaudeArgs(null).includes('--effort'))
  const dir = tmp()
  const r = await runClaude({ prompt: '你好 FAKE_STREAM_GAP=50', bin: FAKE, cwd: dir, env: chatEnv(), effort: 'high' }).promise
  assert.match(r.result.text, /effort=high/)
  assert.equal(r.liveText, r.result.text)
  assert.ok(r.firstTextMs > 0 && r.firstTextMs < r.elapsedMs)
  assert.equal(r.result.numTurns, 2)
  const r2 = await runClaude({ prompt: 'x', bin: FAKE, cwd: dir, env: chatEnv() }).promise
  assert.match(r2.result.text, /effort=none/)
})

// ---------------- mcp-bridge ----------------
const TREE = { children: [
  { path: 'cloudflare', kind: 'http', description: 'Cloudflare read-only' },
  { path: 'github', kind: 'tool', description: 'GitHub REST' },
  { path: 'mcp', kind: 'directory', children: [{ path: 'mcp/brain', kind: 'mcp', description: 'brain' }, { path: 'mcp/cua-driver', kind: 'mcp', description: 'GUI' }] },
  { path: 'system', kind: 'directory', children: [{ path: 'system/sk', kind: 'builtin' }] },
] }
const HELP = {
  cloudflare: [{ name: 'verify_token', effect: 'read' }, { name: 'list_zones', effect: 'read' }],
  github: [{ name: 'create_issue', effect: 'write' }, { name: 'list_pull_requests', effect: 'read' }, { name: 'get_pull_request', effect: 'read' }, ...Array.from({ length: 40 }, (_, i) => ({ name: `tool_${i}`, effect: i % 2 ? 'read' : 'write' }))],
  'mcp/cua-driver': [{ name: 'click', effect: 'write' }, { name: 'list_apps', effect: 'read' }, { name: 'list_windows', effect: 'read' }],
  'mcp/brain': [{ name: 'brain_search', effect: 'read' }],
}
const SCHEMA = { 'github/list_pull_requests': { required: ['owner', 'repo'], properties: { base: {}, page: {}, repo: {}, sort: {}, owner: {}, state: {}, perPage: {}, direction: {} } } }
const TB = { ...config.chat.mcpBridge, url: 'http://127.0.0.1:9/~mcp', headersHelper: '/x/mcp-headers', exclude: ['system', 'mcp/brain'], pinned: { github: ['list_pull_requests', 'get_pull_request', 'not_there'] } }
function fakeFetch(seen = []) {
  return async (url, opts) => {
    seen.push({ url, auth: opts.headers.Authorization })
    const p = new URL(url).pathname.slice(1)
    let body
    if (p === '~tree') body = TREE
    else if (p.endsWith('/~help')) {
      const node = p.slice(0, -'/~help'.length)
      if (HELP[node]) body = { cmds: HELP[node] }
      else { const tool = node.split('/').pop(); body = { cmds: [{ name: tool, inputSchema: SCHEMA[node] || { properties: {} } }] } }
    }
    return { ok: !!body, status: body ? 200 : 404, json: async () => body }
  }
}
const SK = 'tbk_test' + 'x'.repeat(20)
const headersFn = async () => ({ Authorization: `Bearer ${SK}` })

test('工具目录：排除 system 与 mcp/brain；常用工具带参数签名、其余读操作在前；不超过上限', async () => {
  assert.deepEqual(leafNodes(TREE, TB.exclude).map((x) => x.path), ['cloudflare', 'github', 'mcp/cua-driver'])
  assert.equal(signature('list_pull_requests', SCHEMA['github/list_pull_requests']), 'list_pull_requests(owner, repo, state?, perPage?, sort?)')
  assert.equal(signature('ping', null), 'ping')
  const seen = []
  const nodes = await fetchNodes({ url: TB.url, headers: await headersFn(), exclude: TB.exclude, pinned: TB.pinned, fetchFn: fakeFetch(seen) })
  assert.ok(seen.every((s) => s.auth === `Bearer ${SK}`))
  assert.ok(!seen.some((s) => /mcp\/brain|system/.test(s.url)))
  const text = renderCatalog(nodes, { max: 1500, pinned: TB.pinned })
  assert.match(text, /tb_call \{"path":"<节点>\/<工具>"/)
  assert.match(text, /- github（GitHub REST；43 个工具）：list_pull_requests\(owner, repo, state\?, perPage\?, sort\?\) · get_pull_request；其余 41 个用 tb_search/)
  assert.match(text, /- mcp\/cua-driver（GUI；3 个工具）：list_apps · list_windows · click/) // 读操作在前
  assert.match(text, /不走 tb/)
  assert.doesNotMatch(text, /brain_search|system\/sk/)
  const small = renderCatalog(nodes, { max: 400, pinned: TB.pinned })
  assert.ok(small.length <= 400, `${small.length}`)
  assert.match(small, /github/)
  assert.equal(renderCatalog([], {}), '')
})

const alive = async () => true
test('工具目录缓存：首次拉取写缓存（不含 SK）；1 小时内直接用；过期先用旧的、后台刷新；拉取失败不接 tb、5 分钟后再试；关闭时不接', async () => {
  const dir = tmp()
  const file = path.join(dir, 'tb-catalog.json')
  let t = 1_000_000
  const seen = []
  const fetchFn = fakeFetch(seen)
  const r1 = await chatMcpBridge({ tb: TB, file, now: () => t, fetchFn, headersFn, probe: alive })
  assert.deepEqual(r1.server, { type: 'http', url: TB.url, headersHelper: '/x/mcp-headers' })
  assert.deepEqual(r1.server, tbServer(TB))
  assert.match(r1.catalog, /## 工具目录/)
  const raw = fs.readFileSync(file, 'utf8')
  assert.ok(!raw.includes(SK))
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  const n1 = seen.length
  t += 30 * 60000
  assert.equal((await chatMcpBridge({ tb: TB, file, now: () => t, fetchFn, headersFn, probe: alive })).catalog, r1.catalog)
  assert.equal(seen.length, n1) // 缓存新鲜：不请求
  t += 31 * 60000
  let release
  const gate = new Promise((r) => { release = r })
  const slowFetch = async (...a) => { await gate; return fetchFn(...a) }
  const r3 = await chatMcpBridge({ tb: TB, file, now: () => t, fetchFn: slowFetch, headersFn, probe: alive })
  assert.equal(r3.catalog, r1.catalog) // 过期：先用旧的，不等刷新
  release()
  for (let i = 0; i < 50 && JSON.parse(fs.readFileSync(file, 'utf8')).at !== t; i++) await sleep(10)
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).at, t) // 后台刷新完成
  // mcp-bridge 挂了：缓存也过期 → 不接，记失败；5 分钟内不再试
  t += 61 * 60000
  const down = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }) }
  const r4 = await chatMcpBridge({ tb: TB, file, now: () => t, fetchFn: down, headersFn, probe: alive })
  assert.equal(r4.catalog, r1.catalog) // 旧目录还在：这次照用，后台刷新失败
  for (let i = 0; i < 50 && JSON.parse(fs.readFileSync(file, 'utf8')).ok !== false; i++) await sleep(10)
  assert.deepEqual(await chatMcpBridge({ tb: TB, file, now: () => t + 1000, fetchFn, headersFn, probe: alive }), { server: null, catalog: '' }) // 失败后 5 分钟内不接
  assert.match(JSON.parse(fs.readFileSync(file, 'utf8')).error, /ECONNREFUSED/)
  const r5 = await chatMcpBridge({ tb: TB, file, now: () => t + FAIL_RETRY_MS + 1, fetchFn, headersFn, probe: alive })
  assert.match(r5.catalog, /工具目录/) // 5 分钟后重试成功
  // 没有缓存时直接失败（钥匙串读不到）：不接，不抛错
  const r6 = await chatMcpBridge({ tb: TB, file: path.join(dir, 'none.json'), now: () => t, fetchFn, probe: alive, headersFn: async () => { throw new Error('headersHelper 失败（exit 44）') } })
  assert.deepEqual(r6, { server: null, catalog: '' })
  assert.deepEqual(await chatMcpBridge({ tb: { ...TB, enabled: false }, file, fetchFn, headersFn }), { server: null, catalog: '' })
})

test('MCP 配置：私聊 = brain（直连，带 companion 工具开关）+ tb（http + headersHelper，不含 SK）；mcp-bridge 不可用 / 邮件会话只有 brain', async () => {
  const user = { brain: { type: 'stdio', command: '/n', args: ['her', 'mcp'], env: {} } }
  const tbDef = tbServer(TB)
  const both = mcpConfigFor(['brain'], user, { HER_COMPANION_TOOLS: '1' }, { tb: tbDef })
  assert.deepEqual(Object.keys(both.mcpServers), ['brain', 'tb'])
  assert.deepEqual(both.mcpServers.tb, { type: 'http', url: TB.url, headersHelper: '/x/mcp-headers' })
  assert.equal(both.mcpServers.brain.env.HER_COMPANION_TOOLS, '1')
  assert.ok(!JSON.stringify(both).includes('Bearer'))
  const dir = tmp()
  fs.writeFileSync(path.join(dir, 'claude.json'), JSON.stringify({ mcpServers: user }))
  const mail = writeMcpConfig(path.join(dir, 'mail.json'), { names: ['brain'], claudeJson: path.join(dir, 'claude.json'), brainEnv: { HER_MCP_TOOLS: 'brain_search' } }) // tools/mail/outbound.mjs 的调用方式
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(mail, 'utf8')).mcpServers), ['brain'])

  // 守护进程：mcp-bridge 可用 → mcp-tb.json + 目录进系统提示；不可用 → mcp.json，系统提示没有目录
  const { runFn, calls } = streamRunner([])
  let tb = { server: tbDef, catalog: '## 工具目录（本机 mcp-bridge，MCP 服务器 tb）\n- github：list_pull_requests' }
  const { d } = mkDaemon({ runFn, mcpConfig: true, mcpBridge: async () => tb })
  await d.handleEvent(ev({ message_id: 'om_m1' }))
  await d.idle()
  assert.equal(path.basename(calls[0].opts.mcpConfig), 'mcp-tb.json')
  const cfg1 = JSON.parse(fs.readFileSync(calls[0].opts.mcpConfig, 'utf8')).mcpServers
  assert.ok(cfg1.brain)
  assert.deepEqual(cfg1.tb, tbDef)
  assert.match(calls[0].opts.system, /## 工具目录/)
  assert.equal(calls[0].opts.env.ENABLE_TOOL_SEARCH, 'false') // chat.toolSearch 默认 false：MCP 工具一开始就加载，省一轮 ToolSearch
  tb = { server: null, catalog: '' }
  await d.handleEvent(ev({ message_id: 'om_m2' }))
  await d.idle()
  assert.equal(path.basename(calls[1].opts.mcpConfig), 'mcp.json')
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(calls[1].opts.mcpConfig, 'utf8')).mcpServers), ['brain'])
  assert.doesNotMatch(calls[1].opts.system, /工具目录/)
  // mcpBridge 抛错：照常跑，不接 tb
  const r2 = streamRunner([])
  const { d: d2 } = mkDaemon({ runFn: r2.runFn, mcpBridge: async () => { throw new Error('boom') } })
  await d2.handleEvent(ev({ message_id: 'om_m3' }))
  await d2.idle()
  assert.equal(r2.calls.length, 1)
  assert.doesNotMatch(r2.calls[0].opts.system, /工具目录/)
  // chat.toolSearch 不是 false：不设 ENABLE_TOOL_SEARCH（用 claude 默认）
  const r3 = streamRunner([])
  const { d: d3 } = mkDaemon({ runFn: r3.runFn, cfg: { toolSearch: true } })
  await d3.handleEvent(ev({ message_id: 'om_m4' }))
  await d3.idle()
  assert.equal(r3.calls[0].opts.env.ENABLE_TOOL_SEARCH, undefined)
})

// ---------------- 审查修复（2026-12-14）----------------

import { probeAlive, resetProbe } from '../src/tools/work/mcpbridge.mjs'

test('审查 S8：第一段正文不受间隔限制立刻显示，"思考中"不占名额；运行记录带 shownMs（收到消息到卡片见字）', async () => {
  // 复现审查里的时序：message_start（思考中）→ 0.2s 后正文 → 1s 后结束；间隔 1.5s 时正文以前一次都显示不出来
  const script = [se({ type: 'message_start', message: {} }), 200, se({ type: 'content_block_start', index: 0, content_block: { type: 'text' } }), delta('我的直属上级是张三。'), 300]
  const { runFn } = streamRunner(script)
  const { d, io, dir } = mkDaemon({ runFn, cfg: { streamIntervalMs: 1500, effort: 'medium' } })
  await d.handleEvent(ev({ message_id: 'om_f' }))
  await d.idle()
  const ps = patches(io, 'om_f')
  const live = ps.filter((p) => p.template === 'blue')
  assert.ok(live.some((p) => /张三/.test(p.md)), `正文流出来了：${JSON.stringify(live.map((p) => p.md))}`)
  assert.ok(!live.some((p) => /思考中/.test(p.md)), '状态更新让位给正文')
  const runs = fs.readFileSync(path.join(dir, 'runs.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.ok(runs[0].shownMs >= 150 && runs[0].shownMs < 1000, `shownMs ${runs[0].shownMs}`)
})

test('审查 S3：流式尾部截在代码块中间时开头补 ```，代码后面的正文不被包进代码块', () => {
  const code = 'intro\n```js\n' + Array.from({ length: 60 }, (_, i) => `const v${i} = a*b_${i}`).join('\n') + '\n```\n\n后面是普通说明文字'
  const t = tailOf(code, 400)
  assert.match(t, /^…\n```\nconst v/)
  assert.match(t, /```\n\n后面是普通说明文字$/)
  assert.equal((t.match(/```/g) || []).length % 2, 0)
  const still = tailOf('```\n' + 'x = 1\n'.repeat(200), 100) // 还在代码块里：首尾都补
  assert.match(still, /^…\n```\n/)
  assert.match(still, /\n```$/)
  assert.equal(tailOf('短的 ```js 没闭合'), '短的 ```js 没闭合\n```')
})

test('审查 S4：mcp-bridge 能连上但不响应时，探活 500ms 就放弃、5 分钟内不再挂 tb', async () => {
  resetProbe()
  let t = 1000
  const hang = (url, { signal }) => new Promise((_, rej) => signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'TimeoutError' }))))
  const t0 = Date.now()
  assert.equal(await probeAlive('http://127.0.0.1:8787/~mcp', { fetchFn: hang, now: () => t }), false)
  assert.ok(Date.now() - t0 < 1500)
  let asked = 0
  const ok = async () => { asked++; return { ok: true, status: 200, body: null } }
  t = 60000
  assert.equal(await probeAlive('http://127.0.0.1:8787/~mcp', { fetchFn: ok, now: () => t }), false) // 5 分钟内直接不挂
  assert.equal(asked, 0)
  t = 6 * 60000
  assert.equal(await probeAlive('http://127.0.0.1:8787/~mcp', { fetchFn: ok, now: () => t }), true)
  assert.equal(asked, 1)
  // chatMcpBridge：有目录但探活失败 → 不挂、不注入目录
  const dir = tmp()
  const file = path.join(dir, 'c.json')
  fs.writeFileSync(file, JSON.stringify({ at: Date.now(), ok: true, text: '## 工具目录' }))
  assert.deepEqual(await chatMcpBridge({ tb: TB, file, probe: async () => false }), { server: null, catalog: '' })
  resetProbe()
})

test('审查 S7：effort 试用期按话题哈希分成 medium / 不传两组（两组都有），话题里 /effort 仍优先，过期回到 config.effort', () => {
  const cfg = { effort: 'medium', effortTrial: { arms: ['medium', 'default'], until: '2026-12-20' } }
  const now = Date.parse('2026-12-15T10:00:00+08:00')
  const got = new Set(Array.from({ length: 40 }, (_, i) => effortOf({ key: `om_${i}` }, cfg, now)))
  assert.deepEqual([...got].sort(), [null, 'medium'].sort())
  assert.equal(effortOf({ key: 'om_1' }, cfg, now), effortOf({ key: 'om_1' }, cfg, now)) // 同一话题稳定
  assert.equal(effortOf({ key: 'om_1', effort: 'high' }, cfg, now), 'high')
  assert.equal(effortOf({ key: 'om_1' }, cfg, Date.parse('2026-12-21T00:00:01+08:00')), 'medium')
  assert.equal(trialActive(cfg, Date.parse('2026-12-20T23:00:00+08:00')), true)
  assert.equal(trialActive({ effortTrial: null }, now), false)
})
