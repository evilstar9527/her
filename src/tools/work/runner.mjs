// 跑一次 claude：-p stream-json（--include-partial-messages：边生成边拿到正文增量），prompt 走 stdin，加载用户设置（skill / CLAUDE.md / hooks / 认证都来自 ~/.claude），完全放开权限。
// MCP 只加载 config.chat.mcpServers 列出的（默认只有 brain）+ 调用方给的额外服务器（mcp-bridge 的 tb）：--strict-mcp-config --mcp-config <json>，定义取自 ~/.claude.json。
// 子进程放在独立进程组里，/stop 时连同它起的 Bash、MCP 等子孙进程一起终止（SIGTERM，5 秒后 SIGKILL）。
import { remoteCommand } from './remote.mjs'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { HER_BIN, config, HOME, STATE_DIR } from '../../infrastructure/config.mjs'
import { childEnv, clip, redact, readJSON, readText, writeFileAtomic } from '../../infrastructure/util.mjs'
import { resolveClaude } from '../../infrastructure/models/gateway.mjs'
import { codexChatArgs, codexEnv, codexMcpServers, fallbackCfg, resolveCodex } from '../../infrastructure/models/fallback.mjs'
import { terminator, deadline, withoutEnv, tmpOutFile, OUTER_SESSION_ENV } from '../../infrastructure/proc.mjs'
import { codexGuardHooks, guardSettings } from './guard.mjs'

// 外层 Claude Code 会话注入的变量会让子进程以为自己是嵌套会话；CLAUDE_CODE_USE_* 是用户的认证方式，保留。
// HER_LLM / HER_JOB / HER_CHAT*：her 自己的标记，由调用方按需重新设置
const NESTED_ENV = new RegExp(`^(${OUTER_SESSION_ENV}|HER_LLM|HER_JOB|HER_CHAT\\w*|CLAUDE_CODE_(?!USE_)\\w+)$`)
// 会话不该拿到的密钥（终端里起 her chat 时会从 ~/.zshrc 带进来）：MiniMax key 只给守护进程自己合成语音用
const SECRET_ENV = /^(MINIMAX|BAILIAN|DOUBAO|DASHSCOPE|DEEPSEEK)_API_KEY$/
export const chatEnv = (base = childEnv()) => withoutEnv(base, NESTED_ENV, SECRET_ENV)

// system：追加到系统提示词的上下文（飞书私信说明、补收说明）。放系统提示词而不是 prompt 开头，用户发的 /xxx 才仍是 slash command；
// 系统提示词不进会话历史，所以每次运行都要带。mcpConfig：MCP 配置文件路径（给了就只加载它里面的服务器）
// effort：--effort low|medium|high（空 = claude 默认）；partial：--include-partial-messages（流式正文增量，运行中卡片用）
// settings：额外的 settings 文件（PreToolUse 守卫，见 guard.mjs；和用户设置合并）
export const chatClaudeArgs = (sessionId, system = '', mcpConfig = null, { effort = null, partial = false, settings = null } = {}) => [
  '-p', '--output-format', 'stream-json', '--verbose', '--dangerously-skip-permissions',
  ...(partial ? ['--include-partial-messages'] : []),
  ...(settings ? ['--settings', settings] : []),
  ...(effort ? ['--effort', effort] : []),
  ...(mcpConfig ? ['--strict-mcp-config', '--mcp-config', mcpConfig] : []),
  ...(system ? ['--append-system-prompt', system] : []),
  ...(sessionId ? ['--resume', sessionId] : []),
]

// ---------------- 精简 MCP ----------------
// 纯函数：只保留 names 里列出的服务器；定义取自 ~/.claude.json 的 mcpServers，brain 没注册时用本仓库的 her mcp
// brainEnv：追加给 brain 服务器的环境变量（HER_COMPANION_TOOLS=1 开 companion_note；HER_MCP_TOOLS 限定工具列表）——只在 her 自己的飞书/邮件会话里给，终端会话用的 ~/.claude.json 不动
// extra：额外的服务器定义（飞书私聊的 mcp-bridge tb），原样加入；邮件会话不传
export function mcpConfigFor(names = [], userServers = {}, brainEnv = {}, extra = {}) {
  const mcpServers = {}
  for (const n of names) {
    if (userServers[n]) mcpServers[n] = userServers[n]
    else if (n === 'brain') mcpServers[n] = { type: 'stdio', command: process.execPath, args: [HER_BIN, 'mcp'], env: {} }
    if (n === 'brain' && mcpServers[n] && Object.keys(brainEnv).length) mcpServers[n] = { ...mcpServers[n], env: { ...(mcpServers[n].env || {}), ...brainEnv } }
  }
  for (const [n, def] of Object.entries(extra || {})) if (def) mcpServers[n] = def
  return { mcpServers }
}
// 邮箱 MCP 服务器（her mcp-mail）：飞书私聊会话直连 stdio（和 brain 一样），邮件会话不挂
export const mailServer = () => ({ type: 'stdio', command: process.execPath, args: [HER_BIN, 'mcp-mail'], env: {} })
// 写到 file（0600，可能含 MCP 的 env），返回路径；names 不是数组时不限制（返回 null）
export function writeMcpConfig(file, { names = config.chat.mcpServers, claudeJson = path.join(HOME, '.claude.json'), brainEnv = {}, extra = {} } = {}) {
  if (!Array.isArray(names)) return null
  const body = JSON.stringify(mcpConfigFor(names, readJSON(claudeJson, {})?.mcpServers || {}, brainEnv, extra), null, 2) + '\n'
  if (readText(file) !== body) writeFileAtomic(file, body, 0o600)
  return file
}

// 守卫命令（her hook guard）：claude 经 --settings、codex 经 -c hooks.PreToolUse 挂
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`
export const guardCommand = () => `${shq(process.execPath)} ${shq(HER_BIN)} hook guard`
// 守卫 settings 写到 file（内容没变不重写），返回路径
export function writeGuardSettings(file) {
  const body = JSON.stringify(guardSettings(guardCommand()), null, 2) + '\n'
  if (readText(file) !== body) writeFileAtomic(file, body, 0o600)
  return file
}

// 判断某个进程组是不是我们起的 claude（her chat 被硬杀后残留）：组长命令行带着 chatClaudeArgs 的特征参数
export const isChatClaudeCommand = (cmd) => (/\bssh\b/.test(cmd) && /her-chat-remote/.test(cmd)) || (/--output-format stream-json\b/.test(cmd) && /--dangerously-skip-permissions\b/.test(cmd)) ||
  (/\bcodex\b.*\bexec\b/.test(cmd) && /--dangerously-bypass-approvals-and-sandbox\b/.test(cmd) && /--json\b/.test(cmd)) // GPT 兜底（runCodex）

// stream-json 逐行解析：system/init 给 session_id，assistant 里的 tool_use / text 用于进度，result 是最终结果。
// --include-partial-messages 的 stream_event（只看主链，子代理的不算）：liveText = 当前这条模型消息已生成的正文（新消息开始时清空），
// phase = thinking | tool | text | waiting（运行中卡片的简短状态），phaseTool / toolTarget = 正在调的工具及 tb_call 的路径，firstTextAt = 第一段正文到达的时刻
export function createStreamParser({ now = Date.now } = {}) {
  // realText：模型真的说过话（流式正文或非合成的 assistant 文字）；apiError：claude 合成的 API 错误消息（"API Error: 400 …"，is_api_error_message）——
  // 这类消息不算说过话，兜底（chat 换 GPT）据此判断
  const state = { sessionId: null, sawInit: false, lastTool: null, lastText: '', result: null, contextTokens: null, mcpServers: null,
    liveText: '', phase: null, phaseTool: null, toolTarget: null, firstTextAt: null, toolCalls: 0, realText: false, apiError: null }
  const feed = (line) => {
    let j
    try { j = JSON.parse(String(line).trim()) } catch { return null }
    if (!j || typeof j !== 'object') return null
    if (j.type === 'system' && j.subtype === 'init' && j.session_id) { state.sessionId = j.session_id; state.sawInit = true; state.mcpServers = (j.mcp_servers || []).map((m) => m.name) }
    if (j.type === 'stream_event' && !j.parent_tool_use_id) {
      const e = j.event || {}
      if (e.type === 'message_start') { state.liveText = ''; state.phase = 'thinking'; state.phaseTool = null; state.toolTarget = null }
      else if (e.type === 'content_block_start') {
        const b = e.content_block || {}
        if (/thinking/.test(b.type || '')) state.phase = 'thinking'
        else if (/tool_use$/.test(b.type || '')) { state.phase = 'tool'; state.phaseTool = b.name || null; state.toolTarget = null }
        else if (b.type === 'text') state.phase = 'text'
      } else if (e.type === 'content_block_delta' && e.delta?.type === 'text_delta' && e.delta.text) {
        state.liveText += e.delta.text
        state.phase = 'text'
        state.realText = true
        state.firstTextAt ??= now()
      }
    }
    if (j.type === 'user' && !j.parent_tool_use_id) state.phase = 'waiting' // 工具结果回来了，等模型下一轮
    const synthetic = j.type === 'assistant' && (j.is_api_error_message || j.isApiErrorMessage || j.message?.model === '<synthetic>')
    if (synthetic) state.apiError = (j.message?.content || []).map((c) => c.text || '').join(' ').trim() || String(j.error || 'API 错误')
    if (j.type === 'assistant' && !synthetic) {
      // 主链上最近一次模型调用的输入（含缓存读写）= 当前上下文大小，话题按它判断是否该关闭。
      // 不用 result.usage：那是整次运行所有调用的累加（实测 3 次调用时 cache_read 是单次的 2 倍），会严重高估
      const u = j.message?.usage
      if (u && typeof u.input_tokens === 'number' && !j.parent_tool_use_id) state.contextTokens = u.input_tokens + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0)
      for (const c of j.message?.content || []) {
        if (c.type === 'tool_use' && c.name) {
          state.lastTool = c.name
          if (!j.parent_tool_use_id) {
            state.toolCalls++
            state.phase = 'tool'; state.phaseTool = c.name
            state.toolTarget = /tb_call$/.test(c.name) && typeof c.input?.path === 'string' ? c.input.path : null
          }
        }
        if (c.type === 'text' && c.text?.trim()) { state.lastText = c.text.trim(); state.realText = true }
      }
    }
    if (j.type === 'result') {
      if (state.sawInit && j.session_id) state.sessionId = j.session_id // --resume 失败时的 session_id 是那个不存在的旧 id，不采纳
      state.result = {
        text: typeof j.result === 'string' ? j.result : '',
        isError: !!j.is_error || (j.subtype != null && j.subtype !== 'success'),
        subtype: j.subtype || null,
        durationMs: j.duration_ms ?? null,
        costUsd: typeof j.total_cost_usd === 'number' ? j.total_cost_usd : null,
        numTurns: j.num_turns ?? null,
        errors: Array.isArray(j.errors) ? j.errors.map(String) : [],
        startupFailure: j.startup_failure_reason || null,
        terminalReason: j.terminal_reason || null,
        usage: j.usage || null,
      }
    }
    return j
  }
  return { state, feed }
}

// --resume 的会话不存在（被清理、换了机器）：没有 init 就直接以错误结束
export const isResumeFailure = (r) => !r.sawInit && !r.stopReason && (
  /resume/i.test(r.result?.startupFailure || '') ||
  /no conversation found|session .*not found/i.test(`${(r.result?.errors || []).join(' ')} ${r.stderr || ''}`)
)

// 返回 { promise, stop, pid }（pid 也是进程组号）；promise 总是 resolve（不 reject），结果里带 stopReason / spawnError。
// onStop(reason)：开始终止时（/stop、超时、退出）立即回调，调用方据此不再把它当成"运行中"
// 结果另带 firstTextMs：从启动到第一段正文（流式）的毫秒数，没有正文时为 null
// maxMs 按墙钟算（clock 默认 Date.now，每 watchMs 看一次）：笔记本睡眠期间 setTimeout 不走，醒来后发现已超过就立即终止
// firstOutputMs > 0：起来后这么久模型还没吐出任何东西（没有 stream_event / assistant，中转挂着不回、或 claude 在内部反复重试 5xx）就以 'no-response' 终止，
// 调用方据此换 GPT（这时还没说话、没调工具，重跑安全）。只看主链；0 = 不看
export const isModelOutput = (j) => !j.parent_tool_use_id && (j.type === 'stream_event' || (j.type === 'assistant' && !(j.is_api_error_message || j.isApiErrorMessage || j.message?.model === '<synthetic>')))
export function runClaude({ prompt, machine = null, readOnlySummary = false, interactive = false, system = '', sessionId = null, cwd = config.chat.cwd || HOME, bin, env = chatEnv(), mcpConfig = null, effort = null, settings = null, maxMs = 0, firstOutputMs = 0, onUpdate = () => {}, onStop = () => {}, clock = Date.now, watchMs = 15000 }) {
  if (machine) interactive = true
  const exe = machine ? null : bin || config.chat.claudeBin || resolveClaude()
  const args = chatClaudeArgs(sessionId, system, mcpConfig, { effort, partial: true, settings })
  if (readOnlySummary) args.push('--tools','','--no-session-persistence')
  if (interactive) args.push('--input-format', 'stream-json', '--replay-user-messages')
  const remote = machine && remoteCommand(machine, args)
  return spawnStream(remote?.exe || exe, remote?.args || args, createStreamParser(), { header: remote?.header, prompt, interactive, cwd, env, maxMs, firstOutputMs, isOutput: isModelOutput, onUpdate, onStop, clock, watchMs })
}

// 起一个按行输出 JSON 事件的子进程（claude stream-json / codex --json），逐行喂给 parser。parser.finish(res)：进程结束后补全结果（codex 读 -o 文件）
function spawnStream(exe, args, parser, { header = null, prompt, interactive = false, cwd, env, maxMs = 0, firstOutputMs = 0, isOutput = null, onUpdate = () => {}, onStop = () => {}, clock = Date.now, watchMs = 15000 }) {
  const [cmd, argv] = /\.m?js$/.test(exe) ? [process.execPath, [exe, ...args]] : [exe, args] // 测试用的假 claude / codex 可以是 .mjs
  const startedAt = Date.now()
  let stopReason = null
  let exited = false
  let stderr = ''
  let child
  try {
    child = spawn(cmd, argv, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true })
  } catch (e) {
    return { pid: null, stop() {}, promise: Promise.resolve({ ...parser.state, spawnError: redact(e.message), stopReason: null, stderr: '', elapsedMs: 0 }) }
  }
  const term = terminator(child) // 进程组：SIGTERM，5 秒后 SIGKILL
  const stop = (reason = 'stopped') => {
    if (stopReason || exited) return
    stopReason = reason
    try { onStop(reason) } catch {}
    term.term()
  }
  // 保留输入流。Claude 可合并多条输入，也可先返回上一轮 result 再处理后续输入。
  const endInput = () => { if (child.stdin.writable) child.stdin.end(header ? 'EOF\n' : undefined) }
  const pending = new Set()
  const previous = []
  const write = (obj) => child.stdin.write(JSON.stringify(obj) + '\n')
  const send = (content, interrupt = false) => {
    if (exited || stopReason || !child.stdin.writable || parser.state.result) return false
    if (interrupt) write({ type: 'control_request', request_id: randomUUID(), request: { subtype: 'interrupt' } })
    const uuid = randomUUID()
    pending.add(uuid)
    write({ type: 'user', uuid, message: { role: 'user', content } })
    return true
  }
  const limit = deadline(maxMs, () => stop('timeout'), { clock, watchMs })
  let firstOut = firstOutputMs > 0 && isOutput ? setTimeout(() => stop('no-response'), firstOutputMs) : null

  const promise = new Promise((resolve) => {
    let done = false
    let spawnError = null
    let exitTimer = null
    let replayTimer = null
    const finish = (code, signal) => {
      if (done) return
      done = true
      limit.clear()
      clearTimeout(firstOut)
      clearTimeout(exitTimer)
      clearTimeout(replayTimer)
      if (stopReason) term.reap() // 主进程退了，子孙可能还在
      const firstTextMs = parser.state.firstTextAt ? parser.state.firstTextAt - startedAt : null
      const res = { ...parser.state, firstTextMs, exitCode: code ?? null, signal: signal ?? null, stopReason, spawnError, stderr: redact(clip(stderr.trim(), 2000)), elapsedMs: Date.now() - startedAt }
      if (interactive && res.steered && !stopReason) {
        if (pending.size || !res.result) {
          res.result = { isError: true, errors: ['未能确认后续消息处理完成，请先核对进度。'] }
        } else if (previous.length && !res.result.isError) {
          res.result.text = [...previous, res.result.text].join('\n\n')
        }
      }
      try { parser.finish?.(res) } catch {}
      resolve(res)
    }
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      const j = parser.feed(line)
      if (interactive && j?.type === 'user' && j.isReplay) {
        pending.delete(j.uuid)
        if (!pending.size) clearTimeout(replayTimer)
        return
      }
      if (interactive && j?.type === 'result') {
        if (pending.size && parser.state.steered) {
          if (!parser.state.result.isError && parser.state.result.text) previous.push(parser.state.result.text)
          parser.state.result = null
          // 中断的 result 先于下一条用户输入的 replay。继续允许插话，缺少确认时限时关流。
          clearTimeout(replayTimer)
          replayTimer = setTimeout(endInput, 10000)
        } else endInput()
      }
      if (j && firstOut && isOutput(j)) { clearTimeout(firstOut); firstOut = null }
      if (j) { try { onUpdate(parser.state, j) } catch {} }
    })
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-8000) })
    child.on('error', (e) => { spawnError = redact(e.message); exited = true; finish(null, null) })
    // stdout 可能被后台子孙进程继承而迟迟不 close：exit 后最多再等 2 秒收尾
    child.on('exit', (code, signal) => { exited = true; exitTimer = setTimeout(() => finish(code, signal), 2000) })
    child.on('close', (code, signal) => { exited = true; finish(code, signal) })
  })
  child.stdin.on('error', () => {})
  if (header) child.stdin.write(header + '\n')
  if (interactive) send(prompt)
  else child.stdin.end(prompt)
  const steer = (text, interrupt) => {
    if (!send(text, interrupt)) return false
    parser.state.steered = true
    return true
  }
  return { promise, stop, pid: child.pid, ...(interactive ? { steer } : {}) }
}

// ---------------- GPT 兜底（codex exec --json） ----------------
// codex 的事件 → 和 createStreamParser 一样形状的状态（运行中卡片、结果卡片、runs.jsonl 共用）。
// sessionId 永远是 null、sawInit 永远 false：codex 的 thread id 不是 claude 会话，绝不能被当成话题的 sessionId 去 --resume
const HOOK_TRUST_WARN = /dangerously-bypass-hook-trust/ // 挂守卫时 codex 每次都报的提示，不是错误
export function createCodexParser({ now = Date.now, outFile = null } = {}) {
  const state = { provider: 'codex', sessionId: null, sawInit: false, codexThreadId: null, lastTool: null, lastText: '', result: null, contextTokens: null, mcpServers: null,
    liveText: '', phase: null, phaseTool: null, toolTarget: null, firstTextAt: null, toolCalls: 0, realText: false, apiError: null, errors: [], failed: false, usage: null }
  const toolName = (it) => it.type === 'mcp_tool_call' ? `mcp__${it.server}__${it.tool}` : it.type === 'command_execution' ? 'Bash' : it.type === 'file_change' ? 'Edit' : it.type === 'web_search' ? 'WebSearch' : null
  const feed = (line) => {
    let j
    try { j = JSON.parse(String(line).trim()) } catch { return null }
    if (!j || typeof j !== 'object') return null
    if (j.type === 'thread.started') state.codexThreadId = j.thread_id || null
    else if (j.type === 'turn.started') { state.phase = 'thinking' }
    else if (j.type === 'item.started' || j.type === 'item.updated' || j.type === 'item.completed') {
      const it = j.item || {}
      const name = toolName(it)
      if (name) {
        state.phase = 'tool'; state.phaseTool = name; state.lastTool = name
        const args = typeof it.arguments === 'string' ? (() => { try { return JSON.parse(it.arguments) } catch { return null } })() : it.arguments
        state.toolTarget = /tb_call$/.test(name) && typeof args?.path === 'string' ? args.path : null
        if (j.type === 'item.started') state.toolCalls++
        if (j.type === 'item.completed') state.phase = 'waiting'
      } else if (it.type === 'agent_message' && typeof it.text === 'string' && it.text.trim()) {
        state.liveText = it.text
        state.lastText = it.text.trim()
        state.phase = 'text'
        state.realText = true
        state.firstTextAt ??= now()
      } else if (it.type === 'reasoning') state.phase = 'thinking'
      else if (it.type === 'error' && it.message) state.errors.push(String(it.message))
    } else if (j.type === 'turn.completed') {
      const u = j.usage
      if (u && typeof u.input_tokens === 'number') { state.contextTokens = u.input_tokens; state.usage = u }
    } else if (j.type === 'turn.failed') { state.failed = true; if (j.error?.message) state.errors.push(String(j.error.message)) }
    else if (j.type === 'error' && j.message && !HOOK_TRUST_WARN.test(j.message)) state.errors.push(String(j.message))
    return j
  }
  // 结果：-o 写的最后一条回复（没有就用最后一条 agent_message）；非 0 退出、turn.failed、没有任何回复都算出错
  const finish = (res) => {
    let text = ''
    if (outFile) { try { text = fs.readFileSync(outFile, 'utf8').trim() } catch {} ; try { fs.unlinkSync(outFile) } catch {} }
    text ||= state.lastText
    const isError = !!res.spawnError || (res.exitCode != null && res.exitCode !== 0) || state.failed || !text
    const errors = [...new Set(state.errors.map((e) => redact(clip(e, 500))))]
    res.result = res.stopReason ? null : { text: isError && !text ? '' : text, isError, subtype: isError ? 'error' : 'success', durationMs: res.elapsedMs, costUsd: null, numTurns: null, errors: isError && !errors.length && res.stderr ? [clip(res.stderr, 800)] : errors, startupFailure: null, terminalReason: null, usage: state.usage }
  }
  return { state, feed, finish }
}

// 飞书私聊这一轮改用 codex 跑。mcpServers：claude 的 MCP 定义（mcp.json 的 mcpServers），转换见 fallback.codexMcpServers；
// headersFor：http 服务器的 headersHelper 怎么跑（mcpbridge.helperHeaders）。env：守护进程给 claude 的那份（HER_CHAT_* 会并进 stdio MCP 的 env）
// guard：PreToolUse 守卫命令（默认 her hook guard，和 claude 私聊同一个）。null 只给测试用
export async function runCodex({ prompt, persistent = false, resume = null, system = '', cwd = config.chat.cwd || HOME, bin = null, env = chatEnv(), mcpServers = {}, headersFor = null, model = null, effort = null, maxMs = 0, guard = guardCommand(), onUpdate = () => {}, onStop = () => {}, clock = Date.now, watchMs = 15000, outDir = path.join(STATE_DIR, 'run') }) {
  const fb = fallbackCfg()
  const exe = bin || resolveCodex(fb)
  if (!exe) return { pid: null, stop() {}, promise: Promise.resolve({ ...createCodexParser().state, spawnError: '找不到 codex 可执行文件（llm.fallback.bin）', stopReason: null, stderr: '', elapsedMs: 0 }) }
  const passEnv = Object.fromEntries(Object.entries(env).filter(([k]) => /^HER_CHAT\w*$/.test(k)))
  const { servers, env: headerEnv } = await codexMcpServers(mcpServers, { passEnv, headersFor })
  fs.mkdirSync(outDir, { recursive: true })
  const outFile = tmpOutFile(outDir, 'codex-chat')
  const args = codexChatArgs({ persistent, resume, model: model || fb.chatModel || fb.big, effort: effort || fb.effort, system, outFile, mcpServers: servers, guard: guard ? codexGuardHooks(guard) : null })
  return spawnStream(exe, args, createCodexParser({ outFile }), { prompt, cwd, env: codexEnv(env, headerEnv), maxMs, onUpdate, onStop, clock, watchMs })
}

// her chat 被硬杀（SIGKILL、断电以外的崩溃）后残留的 claude 进程组：确认是我们的再终止（SIGTERM，5 秒后 SIGKILL）。
// startedAt 早于本次开机 = 那个组早就没了，组号可能已被别的进程复用，不碰。返回 'none' | 'killed' | 'skipped'
export async function killOrphanGroup(pgid, { startedAt = 0, bootMs, commandOf, graceMs = 5000 } = {}) {
  const groupAlive = () => { try { process.kill(-pgid, 0); return true } catch (e) { return e.code === 'EPERM' } }
  if (!pgid || !groupAlive()) return 'none'
  if (startedAt && bootMs && startedAt < bootMs) return 'skipped'
  const cmd = commandOf(pgid) // 组长可能已退出、只剩子孙（Bash 工具等）：组号在组内还有进程时不会被复用，照样是我们的
  if (cmd && !isChatClaudeCommand(cmd)) return 'skipped'
  try { process.kill(-pgid, 'SIGTERM') } catch {}
  for (let waited = 0; waited < graceMs && groupAlive(); waited += 200) await new Promise((r) => setTimeout(r, 200))
  if (groupAlive()) { try { process.kill(-pgid, 'SIGKILL') } catch {} }
  return 'killed'
}
