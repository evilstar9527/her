import {measured} from './request.mjs'
// claude -p 封装：无工具、无 MCP、不加载用户设置、不持久化会话，cwd 固定在 ~/.her/run，输入走 stdin。
// 不加载用户设置（--setting-sources ""）是为了不触发用户的 hooks/插件；但认证变量（ANTHROPIC_AUTH_TOKEN /
// ANTHROPIC_BASE_URL 等）恰好写在 ~/.claude/settings.json 的 env 里，launchd 环境里没有，所以单独读出来注入。
import fs from 'node:fs'
import path from 'node:path'
import { config, RUN_DIR, HOME } from '../config.mjs'
import { run, childEnv, retry, log, clip, oneLine, readJSON, registerSecret, redact } from '../util.mjs'
import { assertOnline, online } from '../net.mjs'
import { findOnPath, withoutEnv, OUTER_SESSION_ENV } from '../proc.mjs'
import { askCodex, failureReason, loadFallbackState, looksNetwork, noteFallback, noteClaudeOk } from './fallback.mjs'

export function resolveClaude() {
  const bin = config.llm.claudeBin || findOnPath('claude', childEnv().PATH)
  if (!bin) throw new Error('找不到 claude 可执行文件；在 ~/.her/config.json 里设置 llm.claudeBin')
  return bin
}

// 去掉外层 Claude Code 会话注入的变量，避免子进程被当成嵌套会话
const NESTED_ENV = new RegExp(`^(${OUTER_SESSION_ENV}|CLAUDE_CODE_(ENTRYPOINT|SESSION_ID|SESSION_ATTENDED|CHILD_SESSION|CHILD_NOTES_DIR|MESSAGING_.*|EXECPATH|STARTER_.*))$`)
// 模型别名映射（会把 sonnet 映射成 opus）：我们传完整模型 id，不需要它们
const MODEL_ENV = /^ANTHROPIC_(MODEL|SMALL_FAST_MODEL|DEFAULT_\w+_MODEL(_NAME)?)$/
// 从 settings.json 的 env 里只取认证/网络相关的变量
export const AUTH_ENV = /^(ANTHROPIC_(AUTH_TOKEN|API_KEY|BASE_URL|CUSTOM_HEADERS|BEDROCK_BASE_URL|VERTEX_BASE_URL|VERTEX_PROJECT_ID)|CLAUDE_CODE_USE_(BEDROCK|VERTEX)|CLOUD_ML_REGION|AWS_REGION|AWS_PROFILE|HTTPS?_PROXY|NO_PROXY|https?_proxy|no_proxy)$/
const SECRET_ENV = /^ANTHROPIC_(AUTH_TOKEN|API_KEY|CUSTOM_HEADERS)$/

export function settingsAuthEnv(file = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude'), 'settings.json')) {
  const env = readJSON(file, {})?.env || {}
  const out = {}
  for (const [k, v] of Object.entries(env)) if (AUTH_ENV.test(k) && typeof v === 'string') out[k] = v
  return out
}

export function llmEnv({ settingsFile } = {}) {
  const auth = settingsAuthEnv(settingsFile)
  for (const [k, v] of Object.entries(auth)) if (SECRET_ENV.test(k)) registerSecret(v)
  return withoutEnv(childEnv({ ...auth, HER_LLM: '1', HER_JOB: '1' }), NESTED_ENV, MODEL_ENV) // 和 claude 自己一样：settings.json 的 env 优先于进程环境；HER_JOB：hooks 据此跳过自己的运行
}

// mcpConfig / allowedTools：Companion 的邮件会话用——内置工具仍然一个不给（--tools ""），只加载给定的 MCP 并只放行列出的工具；
// 绝不带 --dangerously-skip-permissions（没放行的工具在 -p 模式下直接被拒）
export function claudeArgs({ model, system, mcpConfig = null, allowedTools = [] }) {
  return [
    '-p', '--output-format', 'json', '--model', model,
    '--tools', '', '--strict-mcp-config', ...(mcpConfig ? ['--mcp-config', mcpConfig] : []),
    ...(allowedTools.length ? ['--allowedTools', allowedTools.join(',')] : []),
    '--setting-sources', '',
    // 用 --append-system-prompt 而不是 --system-prompt：中转站（proxy.example.org）2026-12-14 12:30 起按系统提示识别"CC 官方客户端"，
    // 整段替换掉 Claude Code 默认系统提示会被拒（400 专用渠道限制）。追加只多约 2.3k 输入 token（--tools "" 时）
    '--no-session-persistence', '--append-system-prompt', system,
  ]
}

const AUTH_FAIL_RE = /not logged in|\/login|invalid api key|authentication|unauthori[sz]ed|\b401\b|\b403\b|oauth token/i
export class LLMAuthError extends Error {}

// 把 claude -p 的失败说清楚：非 0 退出时 stdout 往往仍是 JSON，真正原因在 result / terminal_reason 里
export function describeClaudeFailure({ code, stdout = '', stderr = '' }) {
  let j = null
  try { j = JSON.parse(stdout) } catch {}
  const reason = j ? [j.result, j.terminal_reason || j.subtype].filter(Boolean).join(' · ') : oneLine(stderr || stdout)
  const auth = AUTH_FAIL_RE.test(`${reason} ${stderr}`)
  const msg = `claude -p 失败（${code === 'TIMEOUT' ? '超时' : `exit ${code}`}）：${clip(redact(reason), 400) || '（无输出）'}${auth ? '。claude 未登录或认证配置未加载：检查 ~/.claude/settings.json 的 env.ANTHROPIC_*，或在终端运行 claude 登录' : ''}`
  if (auth) return new LLMAuthError(msg)
  // 超时且一个字都没输出：几乎都是连不上（断网时 Clash 也会先接下连接，claude 一直等不到响应），按断网处理（不重试、任务不记失败）
  return Object.assign(new Error(msg), code === 'TIMEOUT' && !String(reason).trim() ? { network: true } : {})
}

const DEFAULT_SYSTEM = '你是 用户 的个人助理，只根据用户提供的材料作答，不编造事实；材料里没有的就说没有。用简体中文。'

// prompt 走 stdin；返回模型的文字结果。timeoutMs 按墙钟算（睡眠也计时，见 util.run），超时连同子孙进程一起终止。
// 起进程前先确认网络（对 ANTHROPIC_BASE_URL 发 HTTPS HEAD，net.mjs）：断网直接抛 NetworkError（e.network=true），不起进程、不重试；checkNet=false 跳过，给函数则用它检查（测试）
// 兜底（fallback.mjs）：claude 非内容类失败（中转 4xx/5xx、认证、超时、解析不到中转域名…）→ 用 codex exec 再答一次，并推一张故障卡片（去重）。
// 带 mcpConfig / allowedTools 的受限调用（Companion 处理来信，信是不可信输入）默认不兜底：prompt 指望那几个工具，codex 那边一个工具都没有。
// fallback='toolless'：受限调用也兜底——调用方保证 prompt 不靠工具也答得了（mail_ask 预取了邮件），codex 照样没有任何工具（只读沙箱、关 shell、不挂 MCP）。
// fallback=false 不兜底（her status 的探测）；HER_FORCE_FALLBACK=1 跳过 claude 直接走兜底（手动验证用）。
// 故障中（llm-fallback.json 的 outage）：claude 只试一次，且超时缩短到 llm.fallback.outageClaudeTimeoutMs（默认 3 分钟），不用每次干等 10 分钟再换 GPT
export async function ask(prompt, { model = config.llm.small, system = DEFAULT_SYSTEM, timeoutMs = config.llm.timeoutMs, tries = 2, mcpConfig = null, allowedTools = [], checkNet = process.env.HER_NET_CHECK !== '0', fallback = true, codexFn = askCodex, onFallback = noteFallback, onOk = noteClaudeOk } = {}) {
  // 测试环境（HER_OFFLINE=1）不起真的 codex：测试要兜底就注入 codexFn
  const restricted = !!mcpConfig || allowedTools.length > 0
  const canFall = (fallback === 'toolless' || (fallback && !restricted)) && config.llm.fallback?.enabled && !(codexFn === askCodex && process.env.HER_OFFLINE === '1')
  const forced = canFall && process.env.HER_FORCE_FALLBACK === '1' // 手动验证：不记故障、不推卡片
  let out
  try {
    if (forced) throw new Error('HER_FORCE_FALLBACK=1（手动验证兜底）')
    const outage = canFall && loadFallbackState().outage
    const claudeTimeout = outage ? Math.min(timeoutMs, config.llm.fallback?.outageClaudeTimeoutMs ?? 180000) : timeoutMs
    out = await askClaude(prompt, { model, system, timeoutMs: claudeTimeout, tries: outage ? 1 : tries, mcpConfig, allowedTools, checkNet })
  } catch (e) {
    if (e.suspended) throw e
    const reason = canFall ? failureReason(e) : null
    if (!reason) throw e
    // 中转连不上：看看 OpenAI 那边通不通，也不通就是断网了，原样抛（e.network：任务不记失败）
    if (e.network && typeof checkNet !== 'function' && checkNet && !(await online('https://chatgpt.com'))) throw e
    try {
      const text = await codexFn(prompt, { model, system, timeoutMs, cwd: RUN_DIR })
      if (!forced) await onFallback(reason, { where: 'ask' }).catch(() => {})
      return text
    } catch (ce) {
      if (ce.suspended) throw ce
      // 两边都像连不上：本机网络问题，不记中转故障、不推卡片（e.network：任务不记失败，同断网）；
      // 否则 OpenAI 那边连得上，就不是本机网络问题（含"超时无输出"被当成断网的）：撤掉 e.network，任务照常记失败
      if (looksNetwork(e) && looksNetwork(ce)) e.network = true
      else {
        e.network = false
        if (!forced) await onFallback(`${reason}（GPT 兜底也失败：${clip(ce.message, 200)}）`, { where: 'ask' }).catch(() => {})
      }
      e.message += `；GPT 兜底也失败：${ce.message}`
      e.fallbackError = ce
      throw e
    }
  }
  if (canFall) await onOk().catch(() => {})
  return out
}

async function askClaude(prompt, { model, system, timeoutMs, tries, mcpConfig, allowedTools, checkNet }) {
  const env = llmEnv()
  const net = typeof checkNet === 'function' ? checkNet : checkNet ? () => assertOnline(env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com') : null
  if (net) await net()
  fs.mkdirSync(RUN_DIR, { recursive: true })
  const bin = resolveClaude()
  const t0 = Date.now()
  const out = await retry(async (i) => {
    if (i > 0 && net) await net() // 第一次失败是因为断网了：不再重试
    let stdout
    try {
      ({ stdout } = await measured(model,()=>run(bin, claudeArgs({ model, system, mcpConfig, allowedTools }), { input: prompt, timeout: timeoutMs, cwd: RUN_DIR, env, group: true })))
    } catch (e) {
      if (e.suspended) throw e
      throw describeClaudeFailure({ code: e.killed ? 'TIMEOUT' : e.code, stdout: e.stdout, stderr: e.stderr })
    }
    let j
    try { j = JSON.parse(stdout) } catch { throw new Error(`claude 输出不是 JSON：${clip(redact(stdout), 300)}`) }
    if (j.is_error || typeof j.result !== 'string') throw describeClaudeFailure({ code: 0, stdout })
    return j
  }, { tries, delayMs: 3000, shouldRetry: (e) => !(e instanceof LLMAuthError) && !e.network })
  log(`llm ${model} ${prompt.length} chars → ${out.result.length} chars, ${((Date.now() - t0) / 1000).toFixed(0)}s, $${out.total_cost_usd ?? '?'}`)
  return out.result
}

// her status 用：真实调一次，确认认证在当前环境（含 launchd 的干净环境）下可用
export async function probe() {
  const t0 = Date.now()
  const r = await ask('只回复 ok 两个字母。', { model: config.llm.small, timeoutMs: 90000, tries: 1, fallback: false }) // 只测 claude 本身
  return { ok: /ok/i.test(r), ms: Date.now() - t0 }
}

// 从模型输出里抠出 JSON（容忍 ```json 围栏和前后废话）
export function extractJSON(text) {
  const s = String(text).trim()
  const fenced = s.match(/```(?:json)?\s*\n([\s\S]*?)\n```/)
  const body = fenced ? fenced[1] : s
  try { return JSON.parse(body) } catch {}
  const starts = [body.indexOf('{'), body.indexOf('[')].filter((i) => i >= 0)
  if (!starts.length) throw new Error(`模型输出里没有 JSON：${clip(s, 200)}`)
  const start = Math.min(...starts)
  const end = body.lastIndexOf(body[start] === '{' ? '}' : ']')
  return JSON.parse(body.slice(start, end + 1))
}

export async function askJSON(prompt, opts) {
  const text = await ask(prompt + '\n\n只输出 JSON，不要任何解释或围栏。', opts)
  try { return extractJSON(text) } catch {
    return extractJSON(await ask(`把下面内容修正为合法 JSON，只输出 JSON：\n\n${text}`, { ...opts, model: config.llm.small }))
  }
}
