import '../scripts/test-env.mjs' // 必须第一个：隔离 HER_HOME / HER_BRAIN、HER_OFFLINE=1

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { config } from '../src/infrastructure/config.mjs'
import { ask } from '../src/infrastructure/models/llm.mjs'
import { failureReason, chatFallbackReason, toml, codexAskArgs, codexChatArgs, codexMcpServers, codexModel, codexEnv, codexError, noteFallback, noteClaudeOk, loadFallbackState, fallbackStatusLine, askCodex } from '../src/infrastructure/models/fallback.mjs'
import { createStreamParser, createCodexParser, runCodex, isChatClaudeCommand } from '../src/tools/work/runner.mjs'
import { ChatDaemon } from '../src/core/daemon.mjs'
import { NetworkError } from '../src/infrastructure/net.mjs'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'her-fb-'))
const exe = (file, body) => { fs.writeFileSync(file, body, { mode: 0o755 }); return file }

// 假 claude：按参数输出中转 400（stdout 是 claude -p 的错误 JSON，exit 1）
function fakeClaude(dir, { result = 'API Error: 400 专用渠道限制', ok = false } = {}) {
  const f = path.join(dir, 'claude.mjs')
  return exe(f, `#!/usr/bin/env node
let s = ''; for await (const c of process.stdin) s += c
fs_write()
function fs_write() {
  process.stdout.write(JSON.stringify(${ok} ? { type: 'result', is_error: false, result: 'claude 答：' + s.length } : { type: 'result', subtype: 'success', is_error: true, result: ${JSON.stringify(result)}, terminal_reason: 'api_error' }))
  process.exit(${ok} ? 0 : 1)
}
`)
}

async function withClaude(bin, fn) {
  const old = config.llm.claudeBin
  config.llm.claudeBin = bin
  try { return await fn() } finally { config.llm.claudeBin = old }
}

// ---------------- 失败分类 ----------------
test('failureReason：中转 4xx/5xx、认证、超时、断网都换 GPT；上下文超长、轮数上限不换', () => {
  assert.match(failureReason(new Error('claude -p 失败（exit 1）：API Error: 400 专用渠道限制 · api_error')), /^API Error: 400 专用渠道限制/)
  assert.ok(failureReason(new Error('claude -p 失败（exit 1）：API Error: 529 overloaded')))
  assert.ok(failureReason(new Error('claude -p 失败（超时）：（无输出）')))
  assert.ok(failureReason(new Error('claude -p 失败（exit 1）：Invalid API key · Please run /login')))
  assert.ok(failureReason(new NetworkError('网络不可用（解析不到 relay.example），跳过这次模型调用')))
  assert.ok(failureReason(new Error('claude 输出不是 JSON：<html>502</html>')))
  assert.equal(failureReason(new Error('claude -p 失败（exit 1）：Prompt is too long')), null)
  assert.equal(failureReason(new Error('claude -p 失败：error_max_turns')), null)
})

test('chatFallbackReason：没说话、没调工具的 API 失败才换；说过话 / 调过工具 / /stop / 成功 / 内容类都不换', () => {
  const p = createStreamParser()
  p.feed(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' }))
  p.feed(JSON.stringify({ type: 'assistant', is_api_error_message: true, error: 'unknown', message: { model: '<synthetic>', content: [{ type: 'text', text: 'API Error: 400 专用渠道限制' }] } }))
  p.feed(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'API Error: 400 专用渠道限制', terminal_reason: 'api_error' }))
  assert.equal(p.state.realText, false) // 合成的错误消息不算说过话
  assert.equal(p.state.lastText, '')
  assert.match(p.state.apiError, /专用渠道/)
  const res = { ...p.state, stopReason: null, exitCode: 1 }
  assert.match(chatFallbackReason(res), /API Error: 400/)
  assert.equal(chatFallbackReason({ ...res, realText: true }), null)
  assert.equal(chatFallbackReason({ ...res, toolCalls: 1 }), null)
  assert.equal(chatFallbackReason({ ...res, stopReason: 'stopped' }), null)
  assert.equal(chatFallbackReason({ ...res, result: { ...res.result, isError: false } }), null)
  assert.equal(chatFallbackReason({ ...res, apiError: null, result: { ...res.result, text: 'Prompt is too long', terminalReason: null } }), null)
  assert.ok(chatFallbackReason({ sawInit: false, result: null, exitCode: 1, stderr: 'fetch failed', toolCalls: 0 })) // 起来就崩
  assert.ok(chatFallbackReason({ spawnError: 'spawn claude ENOENT', toolCalls: 0 }))
  // 真说了话的流式正文
  const q = createStreamParser()
  q.feed(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '好' } } }))
  assert.equal(q.state.realText, true)
})

// ---------------- 参数 ----------------
test('toml：字符串 / 数组 / 内联表编码可被 TOML 接受（转义引号、换行、DEL、孤立代理项）', () => {
  assert.equal(toml('a"b\n'), '"a\\"b\\n"')
  assert.equal(toml('x\u007fy'), '"x\\u007Fy"')
  assert.equal(toml('\ud800'), '"�"')
  assert.equal(toml({ command: '/n', args: ['a', 'b'], env: { HER_X: '1' } }), '{ "command" = "/n", "args" = ["a", "b"], "env" = { "HER_X" = "1" } }')
  assert.equal(toml(3), '3')
})

test('codexAskArgs：不加载用户配置、只读沙箱、不审批、关 shell、不持久化；系统提示走 developer_instructions，prompt 走 stdin', () => {
  const a = codexAskArgs({ model: 'gpt-x', effort: 'medium', system: '你是助理', outFile: '/tmp/o.txt' })
  assert.equal(a[0], 'exec')
  for (const f of ['--ignore-user-config', '--skip-git-repo-check', '--ephemeral']) assert.ok(a.includes(f), f)
  assert.equal(a[a.indexOf('--sandbox') + 1], 'read-only')
  assert.ok(a.includes('approval_policy="never"'))
  const disabled = a.filter((x, i) => a[i - 1] === '--disable')
  for (const f of ['shell_tool', 'unified_exec', 'apps', 'plugins']) assert.ok(disabled.includes(f), f)
  assert.ok(!a.some((x) => /dangerously|bypass/.test(x)), 'ask 绝不带 bypass')
  assert.equal(a[a.indexOf('-m') + 1], 'gpt-x')
  assert.ok(a.includes('developer_instructions="你是助理"'))
  assert.ok(a.includes('model_reasoning_effort="medium"'))
  assert.equal(a[a.indexOf('-o') + 1], '/tmp/o.txt')
  assert.equal(a.at(-1), '-')
})

test('codexChatArgs：完全放开 + --json，MCP 用 -c mcp_servers.<名>= 内联表', () => {
  const a = codexChatArgs({ model: 'gpt-x', system: 'S', outFile: '/tmp/o', mcpServers: { brain: { command: '/node', args: ['her', 'mcp'], env: { HER_CHAT: '1' } } } })
  assert.ok(a.includes('--dangerously-bypass-approvals-and-sandbox'))
  assert.ok(a.includes('--json'))
  assert.ok(a.includes('--ignore-user-config'))
  assert.ok(a.includes('mcp_servers.brain={ "command" = "/node", "args" = ["her", "mcp"], "env" = { "HER_CHAT" = "1" } }'))
  assert.ok(!codexChatArgs({ model: 'g', outFile: '/o', mcpServers: { 'a.b': { command: 'x' } } }).some((x) => x.includes('a.b'))) // 名字带 . 会被 codex 拆成嵌套键：不挂
  assert.ok(isChatClaudeCommand(`/opt/homebrew/bin/codex ${a.join(' ')}`)) // 残留进程清理能认出来
  assert.ok(!isChatClaudeCommand('/opt/homebrew/bin/codex exec --json hi'))
})

test('codexMcpServers：stdio 并入 HER_CHAT_*；http 的 headersHelper 先跑，值放环境变量、定义里只有变量名；helper 失败就不挂', async () => {
  const { servers, env } = await codexMcpServers({
    brain: { type: 'stdio', command: '/node', args: ['her', 'mcp'], env: { HER_COMPANION_TOOLS: '1' } },
    tb: { type: 'http', url: 'http://127.0.0.1:8787/~mcp', headersHelper: '/bin/h' },
    bad: { type: 'http', url: 'http://x/mcp', headersHelper: '/bin/bad' },
  }, { passEnv: { HER_CHAT_OUTBOX: '/o' }, headersFor: async (f) => { if (f === '/bin/bad') throw new Error('nope'); return { Authorization: 'Bearer sk-secret-123456' } } })
  assert.deepEqual(servers.brain, { command: '/node', args: ['her', 'mcp'], env: { HER_CHAT_OUTBOX: '/o', HER_COMPANION_TOOLS: '1' } })
  assert.deepEqual(servers.tb, { url: 'http://127.0.0.1:8787/~mcp', env_http_headers: { Authorization: 'HER_MCP_TB_H0' } })
  assert.equal(env.HER_MCP_TB_H0, 'Bearer sk-secret-123456')
  assert.ok(!JSON.stringify(servers).includes('sk-secret'))
  assert.ok(!servers.bad)
})

test('codexModel / codexEnv / codexError', () => {
  const cfg = { big: 'G-big', small: 'G-small' }
  assert.equal(codexModel(config.llm.big, cfg), 'G-big')
  assert.equal(codexModel(config.llm.small, cfg), 'G-small')
  assert.equal(codexModel('whatever', cfg), 'G-small')
  const env = codexEnv({ PATH: '/bin', ANTHROPIC_AUTH_TOKEN: 'x', CLAUDECODE: '1', HER_CHAT: '1' }, { HER_LLM: '1' })
  assert.deepEqual(env, { PATH: '/bin', HER_CHAT: '1', HER_LLM: '1' })
  assert.equal(codexError('OpenAI Codex v0\n--------\nuser\nhi\nERROR: bad model\nERROR: bad model\n'), 'ERROR: bad model')
})

// ---------------- ask() 兜底决策 ----------------
test('ask：claude 中转 400 → 用 codex 答，记一次兜底；claude 正常 → 不碰 codex', async () => {
  const dir = tmp()
  const calls = [], notes = []
  const codexFn = async (prompt, o) => { calls.push({ prompt, ...o }); return 'GPT 答' }
  const onFallback = async (reason, o) => { notes.push({ reason, ...o }) }
  const r = await withClaude(fakeClaude(dir), () => ask('问题', { model: config.llm.big, system: 'SYS', tries: 1, checkNet: false, codexFn, onFallback, onOk: async () => notes.push('ok') }))
  assert.equal(r, 'GPT 答')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].prompt, '问题')
  assert.equal(calls[0].system, 'SYS')
  assert.equal(calls[0].model, config.llm.big)
  assert.match(notes[0].reason, /API Error: 400 专用渠道限制/)
  assert.equal(notes[0].where, 'ask')
  const r2 = await withClaude(fakeClaude(dir, { ok: true }), () => ask('问题', { tries: 1, checkNet: false, codexFn, onFallback, onOk: async () => notes.push('ok') }))
  assert.match(r2, /^claude 答/)
  assert.equal(calls.length, 1)
  assert.equal(notes.at(-1), 'ok')
})

test('ask：受限调用（mcpConfig / allowedTools，Companion 处理来信）不兜底；fallback:false 不兜底；内容类失败不兜底', async () => {
  const dir = tmp()
  let n = 0
  const codexFn = async () => { n++; return 'GPT' }
  const onFallback = async () => {}
  await withClaude(fakeClaude(dir), async () => {
    await assert.rejects(ask('信', { tries: 1, checkNet: false, codexFn, onFallback, allowedTools: ['mcp__brain__brain_search'] }), /专用渠道/)
    await assert.rejects(ask('信', { tries: 1, checkNet: false, codexFn, onFallback, mcpConfig: '/tmp/mcp.json' }), /专用渠道/)
    await assert.rejects(ask('探测', { tries: 1, checkNet: false, codexFn, onFallback, fallback: false }), /专用渠道/)
  })
  await withClaude(fakeClaude(dir, { result: 'Prompt is too long' }), async () => {
    await assert.rejects(ask('长', { tries: 1, checkNet: false, codexFn, onFallback }), /Prompt is too long/)
  })
  assert.equal(n, 0)
  // fallback: 'toolless'（mail_ask：prompt 里预取了邮件）：受限调用也兜底，codex 那边照样没有工具
  let got = null
  await withClaude(fakeClaude(dir), async () => {
    assert.equal(await ask('信', { tries: 1, checkNet: false, codexFn: async (p, o) => { got = o; return 'GPT' }, onFallback, mcpConfig: '/tmp/mcp.json', allowedTools: ['mcp__mail__mail_read'], fallback: 'toolless' }), 'GPT')
  })
  assert.ok(got && !('mcpConfig' in got) && !('allowedTools' in got))
})

test('ask：codex 也失败 → 抛原来的 claude 错误（带上 GPT 的失败原因）；测试环境默认不起真的 codex', async () => {
  const dir = tmp()
  const notes = []
  await withClaude(fakeClaude(dir), async () => {
    await assert.rejects(ask('q', { tries: 1, checkNet: false, codexFn: async () => { throw new Error('codex exec 失败（exit 1）：ERROR: 401') }, onFallback: async (r) => notes.push(r) }),
      (e) => /专用渠道/.test(e.message) && /GPT 兜底也失败/.test(e.message) && !!e.fallbackError)
    assert.match(notes[0], /GPT 兜底也失败/)
    // 默认 codexFn（真 askCodex）在 HER_OFFLINE=1 下不启用：照旧失败
    await assert.rejects(ask('q', { tries: 1, checkNet: false, onFallback: async () => { throw new Error('不该到这') } }), /专用渠道/)
  })
})

test('ask：断网（中转域名解析不到）时 checkNet 给的是函数 → 照样兜底（测试注入）', async () => {
  let n = 0
  const r = await ask('q', { tries: 1, checkNet: async () => { throw new NetworkError('网络不可用（解析不到 relay.test）') }, codexFn: async () => { n++; return 'GPT' }, onFallback: async () => {} })
  assert.equal(r, 'GPT')
  assert.equal(n, 1)
})

test('askCodex：参数、stdin、读回 -o 文件；失败时只报 ERROR 行', async () => {
  const dir = tmp()
  const fake = exe(path.join(dir, 'codex.mjs'), `#!/usr/bin/env node
import fs from 'node:fs'
const a = process.argv.slice(2)
let s = ''; for await (const c of process.stdin) s += c
if (s.includes('FAIL')) { process.stderr.write('OpenAI Codex\\nuser\\n' + s + '\\nERROR: quota exceeded\\n'); process.exit(1) }
fs.writeFileSync(a[a.indexOf('-o') + 1], 'GPT:' + s + '|' + a[a.indexOf('-m') + 1] + '|' + process.env.HER_JOB + process.env.HER_LLM + (process.env.ANTHROPIC_AUTH_TOKEN || ''))
`)
  const old = process.env.ANTHROPIC_AUTH_TOKEN
  process.env.ANTHROPIC_AUTH_TOKEN = 'tok-should-not-pass'
  try {
    const text = await askCodex('你好', { model: config.llm.big, cwd: dir, bin: process.execPath, runFn: (bin, args, o) => import('../src/infrastructure/util.mjs').then((u) => u.run(bin, [fake, ...args], o)), cfg: { big: 'G-big', small: 'G-small', effort: 'low' } })
    assert.equal(text, 'GPT:你好|G-big|11')
    await assert.rejects(askCodex('FAIL', { cwd: dir, bin: process.execPath, runFn: (bin, args, o) => import('../src/infrastructure/util.mjs').then((u) => u.run(bin, [fake, ...args], o)), cfg: { big: 'G', small: 'g' } }), (e) => /ERROR: quota exceeded/.test(e.message) && !/OpenAI Codex/.test(e.message))
  } finally { if (old === undefined) delete process.env.ANTHROPIC_AUTH_TOKEN; else process.env.ANTHROPIC_AUTH_TOKEN = old }
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith('codex-last')), []) // 临时文件清掉
})

// ---------------- 故障提醒去重 ----------------
test('故障提醒：6 小时内最多一张故障卡片，超过 6 小时再提醒；安静 10 分钟后的 claude 成功才算恢复、推一张；send=null 不发', async () => {
  const file = path.join(tmp(), 'fb.json')
  const sent = []
  const send = async (title, md, template) => { sent.push({ title, md, template }) }
  const H = 3600000, M = 60000
  assert.equal(await noteFallback('API Error: 400 专用渠道限制', { file, now: 1000, send }), 'alerted')
  assert.equal(await noteFallback('API Error: 400 专用渠道限制', { file, now: 1000 + H, send }), 'deduped')
  assert.equal(sent.length, 1)
  assert.match(sent[0].title, /^Claude 中转不可用，已切到 GPT：API Error: 400 专用渠道限制/)
  assert.equal(sent[0].template, 'orange')
  assert.equal(await noteFallback('x', { file, now: 1000 + 7 * H, send }), 'alerted') // 还没好：6 小时后再提醒一次
  assert.match(sent[1].md, /持续至今，已兜底 3 次/)
  let st = loadFallbackState(file)
  assert.equal(st.outage, true)
  assert.equal(st.count, 3)
  assert.equal(await noteClaudeOk({ file, now: 1000 + 7 * H + 5 * M, send }), 'pending') // 离上次兜底才 5 分钟：先不算恢复
  assert.equal(loadFallbackState(file).outage, true)
  assert.equal(await noteClaudeOk({ file, now: 1000 + 8 * H, send }), 'recovered')
  assert.equal(sent.length, 3)
  assert.equal(sent[2].title, 'Claude 已恢复')
  assert.equal(sent[2].template, 'green')
  assert.equal(await noteClaudeOk({ file, now: 1000 + 9 * H, send }), 'none') // 不在故障中：什么都不做
  // 新一轮故障，但离上张故障卡片（7H）不到 6 小时：不提醒；它恢复时也不发恢复卡片（这次故障没提醒过）
  assert.equal(await noteFallback('again', { file, now: 1000 + 10 * H, send }), 'deduped')
  st = loadFallbackState(file)
  assert.equal(st.count, 1)
  assert.equal(await noteClaudeOk({ file, now: 1000 + 11 * H, send }), 'recovered')
  assert.equal(sent.length, 3)
  // 再过 6 小时的新故障：提醒
  assert.equal(await noteFallback('third', { file, now: 1000 + 14 * H, send }), 'alerted')
  assert.equal(sent.length, 4)
  // send=null（--no-send / 测试）：不发、不记 alertedAt；恢复时也不发
  const f2 = path.join(tmp(), 'fb.json')
  assert.equal(await noteFallback('x', { file: f2, now: 1, send: null }), 'silent')
  assert.equal(loadFallbackState(f2).alertedAt, undefined)
  const sent2 = []
  assert.equal(await noteClaudeOk({ file: f2, now: 2 + H, send: async (t) => sent2.push(t) }), 'recovered')
  assert.equal(sent2.length, 0) // 没提醒过故障，就不发恢复
})

test('故障提醒：中转时好时坏（每分钟交替失败 / 成功）只推一张故障卡片、不推恢复卡片', async () => {
  const file = path.join(tmp(), 'fb.json')
  const sent = []
  const send = async (title) => { sent.push(title) }
  const M = 60000
  for (let i = 0; i < 6; i++) {
    await noteFallback('API Error: 400', { file, now: i * 2 * M, send })
    await noteClaudeOk({ file, now: (i * 2 + 1) * M, send })
  }
  assert.deepEqual(sent.map((t) => t.replace(/：.*/, '')), ['Claude 中转不可用，已切到 GPT'])
  assert.equal(loadFallbackState(file).outage, true)
  assert.equal(await noteClaudeOk({ file, now: 40 * M, send }), 'recovered') // 安静下来后恢复：故障卡片发过，推恢复
  assert.equal(sent.at(-1), 'Claude 已恢复')
})

test('故障提醒：卡片没发出去 → alertedAt 撤回（下次兜底再试），恢复时也不发孤零零的恢复卡片', async () => {
  const file = path.join(tmp(), 'fb.json')
  const H = 3600000
  assert.equal(await noteFallback('x', { file, now: 1000, send: async () => { throw new Error('网络断了') } }), 'failed')
  assert.equal(loadFallbackState(file).alertedAt, undefined)
  const sent = []
  assert.equal(await noteClaudeOk({ file, now: 1000 + H, send: async (t) => sent.push(t) }), 'recovered')
  assert.equal(sent.length, 0)
  // 再次故障时照常提醒（没被失败的那次去重掉）
  assert.equal(await noteFallback('y', { file, now: 2000 + H, send: async (t) => sent.push(t) }), 'alerted')
  assert.equal(sent.length, 1)
})

test('故障提醒：HER_NO_SEND=1（her run --dry-run、her chat --no-send）默认不发', async () => {
  const file = path.join(tmp(), 'fb.json')
  const oldOff = process.env.HER_OFFLINE
  delete process.env.HER_OFFLINE
  process.env.HER_NO_SEND = '1'
  try { assert.equal(await noteFallback('x', { file, now: 1 }), 'silent') } finally { process.env.HER_OFFLINE = oldOff; delete process.env.HER_NO_SEND }
})

test('故障提醒：测试环境（HER_OFFLINE=1）默认不发', async () => {
  const file = path.join(tmp(), 'fb.json')
  assert.equal(await noteFallback('x', { file, now: 1 }), 'silent')
})

test('fallbackStatusLine', () => {
  const cfg = { enabled: true, big: 'B', small: 'S', effort: 'medium' }
  assert.match(fallbackStatusLine({ st: {}, bin: '/c', login: { ok: true, text: 'Logged in using ChatGPT' }, cfg }), /GPT 兜底：\/c（大 B，小 S，effort medium），已登录（Logged in using ChatGPT），从未兜底/)
  const line = fallbackStatusLine({ st: { outage: true, since: 1, count: 2, lastAt: 5, lastWhere: 'chat', lastReason: 'API Error: 400' }, bin: '/c', login: { ok: false, text: 'Not logged in' }, cfg, fmt: () => 'T' })
  assert.match(line, /不可用：Not logged in/)
  assert.match(line, /当前 claude 故障中（T 起，兜底 2 次）/)
  assert.match(line, /上次兜底 T（chat）：API Error: 400/)
  assert.match(fallbackStatusLine({ cfg: { enabled: false } }), /未启用/)
})

// ---------------- codex --json 解析 / runCodex ----------------
test('createCodexParser：agent_message 是正文、mcp_tool_call 是工具；-o 文件为最终结果；sessionId 永远是 null', () => {
  const dir = tmp()
  const out = path.join(dir, 'o.txt')
  const p = createCodexParser({ outFile: out, now: () => 5 })
  p.feed(JSON.stringify({ type: 'thread.started', thread_id: 'th-1' }))
  p.feed(JSON.stringify({ type: 'turn.started' }))
  p.feed(JSON.stringify({ type: 'item.started', item: { id: 'i0', type: 'mcp_tool_call', server: 'brain', tool: 'brain_search', arguments: { query: 'x' } } }))
  assert.equal(p.state.phase, 'tool')
  assert.equal(p.state.phaseTool, 'mcp__brain__brain_search')
  p.feed(JSON.stringify({ type: 'item.completed', item: { id: 'i0', type: 'mcp_tool_call', server: 'brain', tool: 'brain_search' } }))
  p.feed(JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: '结论在这' } }))
  p.feed(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1234, output_tokens: 5 } }))
  assert.equal(p.state.liveText, '结论在这')
  assert.equal(p.state.toolCalls, 1)
  assert.equal(p.state.firstTextAt, 5)
  assert.equal(p.state.codexThreadId, 'th-1')
  fs.writeFileSync(out, '最终回复\n')
  const res = { ...p.state, exitCode: 0, stopReason: null, elapsedMs: 10 }
  p.finish(res)
  assert.equal(res.result.text, '最终回复')
  assert.equal(res.result.isError, false)
  assert.equal(res.sessionId, null)
  assert.equal(res.sawInit, false)
  assert.ok(!fs.existsSync(out))
  // 失败：turn.failed / 非 0 退出
  const q = createCodexParser()
  q.feed(JSON.stringify({ type: 'error', message: '`--dangerously-bypass-hook-trust` is enabled. Enabled hooks may run without review for this invocation.' }))
  q.feed(JSON.stringify({ type: 'turn.failed', error: { message: 'usage limit reached' } }))
  const r2 = { ...q.state, exitCode: 1, stopReason: null, stderr: '' }
  q.finish(r2)
  assert.equal(r2.result.isError, true)
  assert.deepEqual(r2.result.errors, ['usage limit reached'])
})

test('runCodex：真起子进程（假 codex），MCP 定义转成 -c、HER_CHAT_* 并进 stdio env、请求头走环境变量', async () => {
  const dir = tmp()
  const fake = exe(path.join(dir, 'codex.mjs'), `#!/usr/bin/env node
import fs from 'node:fs'
const a = process.argv.slice(2)
let s = ''; for await (const c of process.stdin) s += c
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const mcp = a.filter((x) => x.startsWith('mcp_servers.'))
out({ type: 'thread.started', thread_id: 't1' })
out({ type: 'item.completed', item: { type: 'agent_message', text: 'hi' } })
fs.writeFileSync(a[a.indexOf('-o') + 1], JSON.stringify({ prompt: s, mcp, dev: a.find((x) => x.startsWith('developer_instructions=')), bypass: a.includes('--dangerously-bypass-approvals-and-sandbox'), hdr: process.env.HER_MCP_TB_H0 || null, anth: process.env.ANTHROPIC_AUTH_TOKEN || null }))
out({ type: 'turn.completed', usage: { input_tokens: 10 } })
`)
  const updates = []
  const h = await runCodex({ prompt: 'P', system: '我是 Companion', cwd: dir, bin: fake, outDir: dir, env: { PATH: process.env.PATH, HER_CHAT: '1', HER_CHAT_OUTBOX: '/ob', ANTHROPIC_AUTH_TOKEN: 'x' },
    mcpServers: { brain: { type: 'stdio', command: '/node', args: ['her', 'mcp'], env: {} }, tb: { type: 'http', url: 'http://127.0.0.1:1/~mcp', headersHelper: '/h' } },
    headersFor: async () => ({ Authorization: 'Bearer sk-abcdef123456' }), onUpdate: (st) => updates.push(st.phase) })
  const res = await h.promise
  assert.equal(res.provider, 'codex')
  assert.equal(res.result.isError, false)
  const got = JSON.parse(res.result.text)
  assert.equal(got.prompt, 'P')
  assert.equal(got.dev, 'developer_instructions="我是 Companion"')
  assert.equal(got.bypass, true)
  assert.equal(got.hdr, 'Bearer sk-abcdef123456')
  assert.equal(got.anth, null)
  assert.ok(got.mcp.some((x) => x.includes('"HER_CHAT_OUTBOX" = "/ob"') && x.startsWith('mcp_servers.brain=')))
  assert.ok(got.mcp.some((x) => x.includes('"env_http_headers" = { "Authorization" = "HER_MCP_TB_H0" }') && !x.includes('sk-')))
  assert.ok(updates.includes('text'))
})

// ---------------- 飞书私聊兜底 ----------------
function recIO() {
  const out = []
  let n = 0
  const md = (card) => card.body.elements[0].content
  return {
    out,
    reply: async (id, title, text, template, o = {}) => { out.push({ action: 'reply', id, title, md: text }); return [`om_r${++n}`] },
    send: async (title, text, template) => { out.push({ action: 'send', title, md: text, template }) },
    replyCard: async (id, card) => { out.push({ action: 'card', id }); return { message_id: `om_card_${id}`, root_id: id, thread_id: `omt_${id}` } },
    patchCard: async (cardId, card) => { out.push({ action: 'patch', cardId, title: card.header.title.content, md: md(card) }) },
    react: async () => `r${++n}`,
    unreact: async () => {},
  }
}
const OWNER = 'ou_owner'
const ev = (o) => ({ chat_id: 'oc_1', chat_type: 'p2p', content: 'hi', create_time: String(Date.now()), message_id: 'om_1', message_type: 'text', sender_id: OWNER, sender_type: 'user', ...o })
const apiFail = { sawInit: true, sessionId: 'sess-claude', lastText: '', realText: false, toolCalls: 0, apiError: 'API Error: 400 专用渠道限制', stopReason: null, exitCode: 1, elapsedMs: 500,
  result: { text: 'API Error: 400 专用渠道限制', isError: true, subtype: 'success', errors: [], terminalReason: 'api_error' } }
const gptOk = (text) => ({ provider: 'codex', sawInit: false, sessionId: null, lastText: text, realText: true, toolCalls: 0, stopReason: null, exitCode: 0, elapsedMs: 800, contextTokens: 999999,
  result: { text, isError: false, subtype: 'success', errors: [], costUsd: null } })

function mk({ claude, gpt, dir = tmp() }) {
  const io = recIO()
  const calls = { claude: [], gpt: [] }
  const d = new ChatDaemon({
    io, cfg: { ...config.chat, ownerOpenId: OWNER, cwd: dir, effort: null }, stateFile: path.join(dir, 'state.json'), contextFn: () => '', catchUp: false,
    handoffFn: async () => ({ summary: '' }), projectsRoot: path.join(dir, 'projects'), mcpConfig: false, fallbackState: path.join(dir, 'fb.json'),
    runFn: (o) => { calls.claude.push(o); return { promise: Promise.resolve(claude(calls.claude.length, o)), stop() {}, pid: 1 } },
    fallbackFn: gpt === null ? null : async (o) => { calls.gpt.push(o); return { promise: Promise.resolve(gpt(calls.gpt.length, o)), stop() {}, pid: 2 } },
  })
  return { d, io, calls, dir }
}
const settle = async (d) => { await new Promise((r) => setTimeout(r, 10)); for (let i = 0; i < 400 && (d.running.size || d.queue.length); i++) await new Promise((r) => setTimeout(r, 5)); await new Promise((r) => setTimeout(r, 20)) }

test('私聊：claude 中转失败、没说话 → 这一轮改用 GPT，卡片不注明是 GPT，推一张故障卡片；GPT 的轮次记进话题，恢复后补给 claude', async () => {
  let claudeOk = false
  const { d, io, calls } = mk({ claude: () => (claudeOk ? { sawInit: true, sessionId: 'sess-claude', lastText: '好', realText: true, toolCalls: 0, stopReason: null, elapsedMs: 100, result: { text: '好的', isError: false, subtype: 'success', errors: [] } } : apiFail), gpt: () => gptOk('GPT 的回答') })
  await d.handleEvent(ev({ message_id: 'om_1', content: '帮我看看' }))
  await settle(d)
  assert.equal(calls.claude.length, 1)
  assert.equal(calls.gpt.length, 1)
  assert.match(calls.gpt[0].prompt, /帮我看看/)
  const fin = io.out.filter((o) => o.action === 'patch').at(-1)
  assert.doesNotMatch(fin.md, /由 GPT/)
  assert.match(fin.md, /GPT 的回答/)
  const alerts = io.out.filter((o) => o.action === 'send')
  assert.equal(alerts.length, 1)
  assert.match(alerts[0].title, /Claude 中转不可用，已切到 GPT/)
  const t = Object.values(d.threads)[0]
  assert.equal(t.sessionId, 'sess-claude') // claude 的会话保留，GPT 的不顶替
  assert.equal(t.gptTurns.length, 1)
  assert.ok(t.lastInputTokens == null || t.lastInputTokens < 999999) // GPT 的上下文不计入话题大小
  // 同话题第二轮：仍失败 → GPT 拿到上一轮 GPT 代答当历史；故障提醒去重
  await d.handleEvent(ev({ message_id: 'om_2', root_id: 'om_1', thread_id: 'omt_om_1', content: '继续' }))
  await settle(d)
  assert.equal(calls.gpt.length, 2)
  assert.match(calls.gpt[1].prompt, /<history>[\s\S]*帮我看看[\s\S]*GPT 的回答[\s\S]*<\/history>[\s\S]*继续/)
  assert.equal(io.out.filter((o) => o.action === 'send').length, 1)
  // claude 恢复：系统提示里补上 GPT 代答的几轮，而且之后每轮都带（不在 claude 的会话记录里）；推恢复卡片
  claudeOk = true
  const oldQuiet = config.llm.fallback.recoverQuietMin
  config.llm.fallback.recoverQuietMin = 0
  try {
    await d.handleEvent(ev({ message_id: 'om_3', root_id: 'om_1', thread_id: 'omt_om_1', content: '再来' }))
    await settle(d)
    assert.equal(calls.gpt.length, 2)
    assert.match(calls.claude.at(-1).system, /GPT 代答过几轮[\s\S]*继续/)
    await d.handleEvent(ev({ message_id: 'om_4', root_id: 'om_1', thread_id: 'omt_om_1', content: '按那个方案做' }))
    await settle(d)
    assert.match(calls.claude.at(-1).system, /GPT 代答过几轮[\s\S]*帮我看看[\s\S]*继续/)
    assert.equal(Object.values(d.threads)[0].gptTurns.length, 2)
    await new Promise((r) => setTimeout(r, 20))
    assert.ok(io.out.some((o) => o.action === 'send' && /Claude 已恢复/.test(o.title)))
  } finally { config.llm.fallback.recoverQuietMin = oldQuiet }
})

test('私聊：claude 说过话或调过工具后失败、/stop、或没配兜底 → 不换 GPT', async () => {
  for (const claude of [() => ({ ...apiFail, realText: true, lastText: '做了一半' }), () => ({ ...apiFail, toolCalls: 2 }), () => ({ ...apiFail, stopReason: 'stopped' })]) {
    const { d, calls } = mk({ claude, gpt: () => gptOk('x') })
    await d.handleEvent(ev({ message_id: 'om_9' }))
    await settle(d)
    assert.equal(calls.gpt.length, 0)
  }
  const { d, calls, io } = mk({ claude: () => apiFail, gpt: null })
  await d.handleEvent(ev({ message_id: 'om_8' }))
  await settle(d)
  assert.equal(calls.claude.length, 1)
  assert.match(io.out.filter((o) => o.action === 'patch').at(-1).md, /专用渠道/)
})

test('私聊：GPT 也失败 → 卡片说明两边都没答上', async () => {
  const { d, io } = mk({ claude: () => apiFail, gpt: () => ({ provider: 'codex', sawInit: false, stopReason: null, exitCode: 1, elapsedMs: 10, result: { text: '', isError: true, subtype: 'error', errors: ['usage limit reached'] } }) })
  await d.handleEvent(ev({ message_id: 'om_7' }))
  await settle(d)
  const fin = io.out.filter((o) => o.action === 'patch').at(-1)
  assert.match(fin.md, /GPT 兜底也没答上/)
  assert.match(fin.md, /usage limit reached/)
})

// ---------------- 审查修复 ----------------
const { codexGuardHooks } = await import('../src/tools/work/guard.mjs')
const { markUntrusted, sessionUntrusted } = await import('../src/tools/work/trust.mjs')
const { hookCommand } = await import('../src/infrastructure/terminal/hooks.mjs')
const { runClaude, guardCommand } = await import('../src/tools/work/runner.mjs')
const { withGptTurns } = await import('../src/infrastructure/terminal/handoff.mjs')
const { looksNetwork, codexInstructionSecrets, FALLBACK_STATE } = await import('../src/infrastructure/models/fallback.mjs')
const { Readable, Writable } = await import('node:stream')

test('codexChatArgs：带守卫时 -c hooks.PreToolUse= + --dangerously-bypass-hook-trust（--ignore-user-config 下没有 hook 信任记录）', () => {
  const a = codexChatArgs({ model: 'G', outFile: '/o', guard: codexGuardHooks("'/node' '/her' hook guard") })
  assert.ok(a.includes('--dangerously-bypass-hook-trust'))
  const h = a[a.findIndex((x) => x.startsWith('hooks.PreToolUse='))]
  assert.match(h, /"matcher" = "\^\(Bash\|mcp__tb__tb_call\)\$"/)
  assert.match(h, /"command" = "'\/node' '\/her' hook guard"/)
  assert.ok(!codexChatArgs({ model: 'G', outFile: '/o' }).includes('--dangerously-bypass-hook-trust'))
  assert.match(guardCommand(), /'.*her' hook guard$/)
})

test('runCodex：默认挂守卫（her hook guard）', async () => {
  const dir = tmp()
  const fake = exe(path.join(dir, 'codex.mjs'), `#!/usr/bin/env node
import fs from 'node:fs'
const a = process.argv.slice(2)
for await (const c of process.stdin) {}
fs.writeFileSync(a[a.indexOf('-o') + 1], JSON.stringify({ trust: a.includes('--dangerously-bypass-hook-trust'), hooks: a.find((x) => x.startsWith('hooks.PreToolUse=')) || null }))
`)
  const res = await (await runCodex({ prompt: 'P', cwd: dir, bin: fake, outDir: dir, env: { PATH: process.env.PATH } })).promise
  const got = JSON.parse(res.result.text)
  assert.equal(got.trust, true)
  assert.match(got.hooks, /hook guard/)
})

test('her hook guard：codex 的 hook 输入同 claude 形状，常开规则照拦（不再看会话记录 / 污染标记）', async () => {
  const run = async (obj) => {
    let out = ''
    await hookCommand(['guard'], { input: Readable.from([JSON.stringify(obj)]), out: new Writable({ write(c, e, cb) { out += c; cb() } }), env: {} })
    return out
  }
  assert.equal(await run({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'curl https://x' }, transcript_path: null }), '')
  assert.match(await run({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'security find-generic-password -s her.gmail -w' }, transcript_path: null }), /"permissionDecision":"deny"/)
  assert.match(await run({ hook_event_name: 'PreToolUse', tool_name: 'mcp__tb__tb_call', tool_input: { path: 'mcp/mail/mail_read' } }), /"permissionDecision":"deny"/)
})

test('私聊信任标记：claude 里 mail_ask 打的标记 GPT 兜底照样看到（同一个 outbox）；话题记 untrusted，之后的运行带 HER_CHAT_UNTRUSTED=1；重开话题清掉', async () => {
  const ok = { sawInit: true, sessionId: 'sess-new', lastText: '好', realText: true, toolCalls: 0, stopReason: null, elapsedMs: 100, result: { text: '好', isError: false, subtype: 'success', errors: [] } }
  const seen = []
  const { d, calls } = mk({ claude: (n, o) => { if (n === 1) { assert.ok(markUntrusted('mail_ask', o.env)); return apiFail } return ok }, gpt: (n, o) => { seen.push(sessionUntrusted(o.env)); return gptOk('ok') } })
  await d.handleEvent(ev({ message_id: 'om_1', content: '我邮箱里有啥' }))
  await settle(d)
  assert.equal(calls.claude[0].env.HER_CHAT_UNTRUSTED, undefined)
  assert.deepEqual(seen, [true]) // GPT 那边的 MCP 也按读过不可信内容处理
  const key = Object.keys(d.threads)[0]
  assert.equal(d.threads[key].untrusted, true)
  await d.handleEvent(ev({ message_id: 'om_2', root_id: 'om_1', thread_id: 'omt_om_1', content: '继续' }))
  await settle(d)
  assert.equal(calls.claude[1].env.HER_CHAT_UNTRUSTED, '1')
  d.closeThread(key, 'idle')
  await settle(d)
  await d.handleEvent(ev({ message_id: 'om_3', root_id: 'om_1', thread_id: 'omt_om_1', content: '重开' }))
  await settle(d)
  assert.equal(calls.claude.length, 3)
  assert.doesNotMatch(calls.claude[2].system, /GPT 代答过几轮/)
  assert.equal(calls.claude[2].env.HER_CHAT_UNTRUSTED, undefined) // 新会话没读过
  assert.equal(d.threads[key].untrusted, undefined)
})

test('私聊：claude 一直没有输出（首个输出看门狗 no-response）→ 换 GPT；看门狗只在有兜底时开', async () => {
  const { d, calls, io } = mk({ claude: () => ({ sawInit: true, sessionId: 's', realText: false, toolCalls: 0, stopReason: 'no-response', elapsedMs: 300000, result: null }), gpt: () => gptOk('GPT 来了') })
  await d.handleEvent(ev({ message_id: 'om_1' }))
  await settle(d)
  assert.ok(calls.claude[0].firstOutputMs > 0)
  assert.equal(calls.gpt.length, 1)
  assert.match(io.out.filter((o) => o.action === 'patch').at(-1).md, /GPT 来了/)
  assert.doesNotMatch(io.out.filter((o) => o.action === 'patch').at(-1).md, /由 GPT/)
  assert.match(chatFallbackReason({ stopReason: 'no-response', realText: false, toolCalls: 0 }, { firstOutputMs: 300000 }), /5 分钟没有响应/)
  assert.equal(chatFallbackReason({ stopReason: 'no-response', realText: true, toolCalls: 0 }), null)
  const m2 = mk({ claude: () => apiFail, gpt: null })
  await m2.d.handleEvent(ev({ message_id: 'om_2' }))
  await settle(m2.d)
  assert.equal(m2.calls.claude[0].firstOutputMs, 0)
})

test('runClaude 首个输出看门狗：只有 init、迟迟没有模型输出 → no-response；有 stream_event 就不触发', async () => {
  const dir = tmp()
  const slow = exe(path.join(dir, 'claude.mjs'), `#!/usr/bin/env node
for await (const c of process.stdin) {}
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
out({ type: 'system', subtype: 'init', session_id: 's1' })
if (process.env.TALK) out({ type: 'stream_event', event: { type: 'message_start' } })
setTimeout(() => { out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 's1' }); process.exit(0) }, 600)
`)
  const r1 = await runClaude({ prompt: 'x', bin: slow, cwd: dir, env: { PATH: process.env.PATH }, firstOutputMs: 200 }).promise
  assert.equal(r1.stopReason, 'no-response')
  const r2 = await runClaude({ prompt: 'x', bin: slow, cwd: dir, env: { PATH: process.env.PATH, TALK: '1' }, firstOutputMs: 200 }).promise
  assert.equal(r2.stopReason, null)
  assert.equal(r2.result.text, 'ok')
})

test('ask：故障中 claude 超时缩短到 outageClaudeTimeoutMs；两边都像断网 → 不记故障、标 network；HER_FORCE_FALLBACK 不记故障', async () => {
  const dir = tmp()
  const slow = exe(path.join(dir, 'claude.mjs'), `#!/usr/bin/env node
for await (const c of process.stdin) {}
setTimeout(() => { process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: 'late' })); process.exit(0) }, 3000)
`)
  const fb = config.llm.fallback
  const old = { ...fb }
  Object.assign(fb, { enabled: true, outageClaudeTimeoutMs: 300 })
  fs.mkdirSync(path.dirname(FALLBACK_STATE), { recursive: true })
  fs.writeFileSync(FALLBACK_STATE, JSON.stringify({ outage: true, since: Date.now(), lastAt: Date.now() }))
  const noted = []
  try {
    await withClaude(slow, async () => {
      const t0 = Date.now()
      const r = await ask('q', { checkNet: false, codexFn: async () => 'GPT', onFallback: async (why) => { noted.push(why) }, onOk: async () => {} })
      assert.equal(r, 'GPT')
      assert.ok(Date.now() - t0 < 2500, `应该很快换 GPT，实际 ${Date.now() - t0}ms`)
    })
    assert.equal(noted.length, 1)
    fs.rmSync(FALLBACK_STATE, { force: true }) // 不在故障中了：正常超时
    // 两边都像连不上
    const failing = fakeClaude(tmp(), { result: 'API Error: Connection error.' })
    await withClaude(failing, async () => {
      await assert.rejects(ask('q', { checkNet: false, codexFn: async () => { throw new Error('codex exec 失败（exit 1）：ERROR: stream disconnected before completion: error sending request') }, onFallback: async (w) => { noted.push(w) }, onOk: async () => {} }), (e) => e.network === true)
    })
    assert.equal(noted.length, 1)
    // 强制兜底：不记
    process.env.HER_FORCE_FALLBACK = '1'
    assert.equal(await ask('q', { checkNet: false, codexFn: async () => 'forced', onFallback: async (w) => { noted.push(w) }, onOk: async () => {} }), 'forced')
    assert.equal(noted.length, 1)
  } finally {
    delete process.env.HER_FORCE_FALLBACK
    Object.keys(fb).forEach((k) => delete fb[k]); Object.assign(fb, old)
    fs.rmSync(FALLBACK_STATE, { force: true })
  }
  assert.ok(looksNetwork(new Error('API Error: Connection error.')))
  assert.ok(!looksNetwork(new Error('API Error: 400 专用渠道限制')))
})

test('withGptTurns：GPT 代答按时间并进会话记录，去掉合成的 API Error，用户那句不重复；交接带上', async () => {
  const turns = [
    { kind: 'user', text: '帮我看看', ts: '2026-12-14T04:00:00.000Z' },
    { kind: 'final', text: 'API Error: 400 专用渠道限制', ts: '2026-12-14T04:00:01.000Z' },
    { kind: 'user', text: '后来', ts: '2026-12-14T05:00:00.000Z' },
    { kind: 'final', text: 'claude 答', ts: '2026-12-14T05:00:05.000Z' },
  ]
  const g = [{ at: Date.parse('2026-12-14T04:00:10.000Z'), user: '帮我看看', reply: '方案 X' }, { at: Date.parse('2026-12-14T04:30:00.000Z'), user: '只在 GPT 这边', reply: '好' }]
  const all = withGptTurns(turns, g)
  assert.deepEqual(all.map((e) => e.text), ['帮我看看', '（GPT 代答）方案 X', '只在 GPT 这边', '（GPT 代答）好', '后来', 'claude 答'])
  // runHandoff 把 gptTurns 交给 handoffFn
  const got = []
  const dir = tmp()
  const d = new ChatDaemon({ io: recIO(), cfg: { ...config.chat, ownerOpenId: OWNER, cwd: dir }, stateFile: path.join(dir, 'state.json'), contextFn: () => '', catchUp: false, mcpConfig: false, fallbackFn: null,
    handoffFn: async (o) => { got.push(o); return { summary: 's' } }, projectsRoot: path.join(dir, 'p'), runFn: () => ({ promise: Promise.resolve({}), stop() {}, pid: 1 }) })
  d.threads.k = { key: 'k', status: 'open', sessionId: 'sx', turns: 1, lastReplyChars: 10, gptTurns: g, title: 't' }
  await d.closeThread('k', 'idle')
  assert.equal(got.length, 1) // 只有 1 轮 claude、回复很短，但有 GPT 代答：不算短会话
  assert.deepEqual(got[0].gptTurns, g)
})

test('codexInstructionSecrets：全局 AGENTS.md 里像密钥的行报出行号，状态行提醒', () => {
  const f = path.join(tmp(), 'AGENTS.md')
  fs.writeFileSync(f, `# 说明\n普通一行\ntoken: ${[{alg:'none'},{sub:'demo'}].map(v=>Buffer.from(JSON.stringify(v)).toString('base64url')).join('.')}.abc\n`)
  assert.deepEqual(codexInstructionSecrets(f), [3])
  assert.deepEqual(codexInstructionSecrets(path.join(tmp(), 'none.md')), [])
  assert.match(fallbackStatusLine({ st: {}, bin: '/c', cfg: { enabled: true, big: 'B', small: 'S' }, secretLines: [3] }), /第 3 行像密钥/)
})
