import {measured} from './request.mjs'
// Claude 兜底：中转站 / API / 认证 / 网络出问题时改用 Codex CLI（用户 的 ChatGPT 订阅，~/.codex/auth.json）。
// 2026-12-14 12:30 中转开始拒绝请求（400 专用渠道限制），后台任务静默失败了几个小时 —— 所以：
// - ask()（llm.mjs）：claude 非内容类失败 → 用 codex exec 再答一次（只读沙箱、关掉 shell，不加载用户 config.toml）
// - 飞书私聊（tools/work/runner.mjs runCodex）：claude 还没说出任何话、没调任何工具就因上面这类原因失败 → 这一轮改用 codex 跑
// - 每次故障只推一张卡片（alertEveryHours 内不重复），claude 恢复时再推一张；HER_OFFLINE（测试）一律不发
import fs from 'node:fs'
import path from 'node:path'
import { config, HOME, STATE_DIR } from '../config.mjs'
import { childEnv, clip, localStamp, log, oneLine, readJSON, redact, run, writeFileAtomic } from '../util.mjs'
import { withLockSync } from '../scheduler/state.mjs'
import { findOnPath, withoutEnv, tmpOutFile, OUTER_SESSION_ENV } from '../proc.mjs'

export const FALLBACK_STATE = path.join(STATE_DIR, 'llm-fallback.json')
export const fallbackCfg = () => config.llm.fallback || {}

export const resolveCodex = (cfg = fallbackCfg()) => cfg.bin || findOnPath('codex', childEnv().PATH)

// claude 的模型 → GPT：大模型对大模型，其余（小模型、没配的）用小模型
export const codexModel = (model, cfg = fallbackCfg(), llm = config.llm) => (model && model === llm.big ? cfg.big : cfg.small) || cfg.big

// ---------------- 失败分类 ----------------
// 内容类失败（换个模型也大概率一样，或者不该悄悄换）：上下文超长、轮数上限
const CONTENT_RE = /prompt is too long|context (length|window)|maximum context|too many tokens|max[_ ]turns|error_max_turns/i
// ask()：claude -p 的失败几乎都是基础设施问题（中转 4xx/5xx、认证、超时、断网、进程起不来、输出不是 JSON），
// 所以反过来列：除了内容类，都换 codex。返回一行原因（卡片和日志用），null = 不该换
export function failureReason(e) {
  const msg = oneLine(redact(e?.message ?? e ?? ''))
  if (CONTENT_RE.test(msg)) return null
  if (e?.network) return clip(msg || '网络不可用', 160)
  const m = msg.match(/API Error:?\s*\d{3}[^。]*/i)
  return clip((m ? m[0] : msg) || '未知错误', 160)
}

// 像断网 / 连不上（claude 的 "Connection error"、codex 的 dns error / stream disconnected…）：两边都这样就是本机网络问题，不算中转故障
const NET_RE = /connection (error|refused|reset|closed)|ECONN\w+|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|fetch failed|socket hang up|dns error|failed to lookup|could not resolve|error sending request|network (is )?unreachable|stream disconnected|网络不可用/i
export const looksNetwork = (e) => !!e?.network || NET_RE.test(String(e?.message ?? e ?? ''))

// 这一轮该不该换 GPT 重跑：claude 失败了（不是 /stop、超时、退出；'no-response' = 首个输出看门狗到点，算失败），而且还没说过任何话、没调过任何工具（重跑不会重复副作用），
// 原因不是内容类（上下文超长、轮数上限）。返回一行原因，null = 不换
export function chatFallbackReason(res, { firstOutputMs = 0 } = {}) {
  if (!res || res.realText || res.toolCalls > 0) return null
  if (res.stopReason === 'no-response') return `claude ${firstOutputMs ? `${Math.round(firstOutputMs / 60000)} 分钟` : '很久'}没有响应（中转无应答）`
  if (res.stopReason) return null
  const ok = !res.spawnError && res.result && !res.result.isError
  if (ok) return null
  const text = [res.apiError, res.spawnError, res.result?.text, ...(res.result?.errors || []), res.result?.terminalReason, !res.result ? `claude 异常退出 exit ${res.exitCode ?? '?'} ${res.stderr || ''}` : ''].filter(Boolean).join(' · ')
  return failureReason(new Error(text || 'claude 失败（无输出）'))
}

// ---------------- codex exec 参数 ----------------
// -c 的值按 TOML 解析（失败会当成字面字符串！），所以自己编码：JSON 字符串基本兼容 TOML basic string，
// 另外转义 DEL、去掉孤立代理项（TOML 不收 \uD800 这类转义）
export function toml(v) {
  if (v == null) return '""'
  if (typeof v === 'string') return JSON.stringify(v.toWellFormed()).replace(/\u007f/g, '\\u007F')
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  if (Array.isArray(v)) return `[${v.map(toml).join(', ')}]`
  return `{ ${Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => `${JSON.stringify(k)} = ${toml(x)}`).join(', ')} }`
}

// 两种调用共用：不加载 ~/.codex/config.toml（用户 的十来个 MCP、插件，有的认证失败还很吵，启动慢）——认证仍用 CODEX_HOME/auth.json；
// 不持久化会话（--ephemeral：不进 ~/.codex/sessions，her 的会话扫描、交接摘要也不会把它当成 用户 的会话）。
// 注意：~/.codex/AGENTS.md（全局用户说明）codex 没有开关能不加载，会一起带上
const BASE = ['exec', '--ignore-user-config', '--skip-git-repo-check', '--ephemeral', '--color', 'never']
// ChatGPT 的 connectors（Gmail、GitHub…）、插件、生图不给：Gmail connector 能直接发信，her 的规矩是只建草稿
const NO_EXTRAS = ['--disable', 'apps', '--disable', 'plugins', '--disable', 'image_generation', '-c', 'web_search="disabled"']

// ask() 用：只读沙箱、不问审批（approval_policy=never：要审批的一律拒），关掉 shell（shell_tool / unified_exec）。
// 实测（codex-cli 0.177.4）：这样模型没有能执行命令的工具，apply_patch 写文件被只读沙箱挡住
export function codexAskArgs({ model, effort = 'medium', system = '', outFile }) {
  return [
    ...BASE, '--sandbox', 'read-only', '-c', 'approval_policy="never"',
    '--disable', 'shell_tool', '--disable', 'unified_exec', '--disable', 'multi_agent', ...NO_EXTRAS,
    '-m', model, ...(effort ? ['-c', `model_reasoning_effort=${toml(effort)}`] : []),
    ...(system ? ['-c', `developer_instructions=${toml(system)}`] : []),
    '-o', outFile, '-',
  ]
}

// 飞书私聊用：和 claude 私聊一样完全放开（--dangerously-bypass-approvals-and-sandbox，用户 已接受），MCP 只挂传进来的（-c mcp_servers.<名>=…）。
// guard：PreToolUse 守卫（tools/work/guard.mjs 的 codexGuardHooks），经 -c hooks.PreToolUse= 挂上；--ignore-user-config 不读 config.toml 里的 hook 信任记录，
// 所以要 --dangerously-bypass-hook-trust 才会跑（副作用：~/.codex/hooks.json 里 用户 自己的 hooks 也会跑）
export function codexChatArgs({ persistent = false, resume = null, model, effort = 'medium', system = '', outFile, mcpServers = {}, guard = null }) {
  return [
    ...(resume ? ['exec', 'resume', '--ignore-user-config', '--skip-git-repo-check'] : persistent ? BASE.filter(x => x !== '--ephemeral') : BASE), '--dangerously-bypass-approvals-and-sandbox', ...NO_EXTRAS, '--json',
    ...(guard?.length ? ['--dangerously-bypass-hook-trust', '-c', `hooks.PreToolUse=${toml(guard)}`] : []),
    '-m', model, ...(effort ? ['-c', `model_reasoning_effort=${toml(effort)}`] : []),
    // -c 的键按 "." 直接切分、不认 TOML 引号（实测 mcp_servers."tb" 会得到名为 "\"tb\"" 的服务器）：名字只收 [A-Za-z0-9_-]
    ...Object.entries(mcpServers).filter(([n]) => /^[\w-]+$/.test(n)).flatMap(([n, def]) => ['-c', `mcp_servers.${n}=${toml(def)}`]),
    ...(system ? ['-c', `developer_instructions=${toml(system)}`] : []),
    '-o', outFile, ...(resume ? [resume] : []), '-',
  ]
}

// claude 的 MCP 定义（mcp.json 的 mcpServers）→ codex 的。
// stdio：codex 不把自己的环境变量整个传给 MCP 子进程（只传 HOME、PATH 这类白名单），所以 passEnv（HER_CHAT_OUTBOX 等）显式并进 env。
// http：claude 的 headersHelper codex 不支持 —— 由调用方先跑 helper（headersFor），请求头的值放进 codex 进程的环境变量，
// 定义里只写 env_http_headers（头名 → 变量名），密钥不进命令行、不落盘
export async function codexMcpServers(servers = {}, { passEnv = {}, headersFor = null } = {}) {
  const out = {}, env = {}
  for (const [name, def] of Object.entries(servers || {})) {
    if (!def) continue
    if (def.command) {
      out[name] = { command: def.command, args: def.args || [], env: { ...passEnv, ...(def.env || {}) }, ...(def.cwd ? { cwd: def.cwd } : {}) }
    } else if (def.url) {
      const s = { url: def.url }
      const headers = { ...(def.headers || {}) }
      if (def.headersHelper && headersFor) {
        try { Object.assign(headers, await headersFor(def.headersHelper)) } catch (e) { log(`codex 兜底：MCP ${name} 的 headersHelper 失败，不挂它：${redact(e.message)}`); continue }
      }
      const keys = Object.keys(headers)
      if (keys.length) {
        s.env_http_headers = {}
        keys.forEach((h, i) => { const v = `HER_MCP_${name.replace(/\W/g, '_').toUpperCase()}_H${i}`; env[v] = String(headers[h]); s.env_http_headers[h] = v })
      }
      out[name] = s
    }
  }
  return { servers: out, env }
}

// 去掉外层会话注入的变量；ANTHROPIC_* 是 claude 的认证，codex 用不到，不往下传
const DROP_ENV = new RegExp(`^(${OUTER_SESSION_ENV}|CLAUDE_CODE_\\w+|ANTHROPIC_\\w+|CODEX_THREAD_ID|CODEX_SANDBOX\\w*)$`)
export const codexEnv = (base = childEnv(), extra = {}) => ({ ...withoutEnv(base, DROP_ENV), ...extra })

// codex 的 stderr 里有横幅、回显的 prompt：只取 ERROR 行（去重），没有就取最后几行
export function codexError(stderr = '') {
  const lines = String(stderr).split('\n').map((l) => l.trim()).filter(Boolean)
  const errs = [...new Set(lines.filter((l) => /^(ERROR|error)\b|^Error:/.test(l)))]
  return clip(redact((errs.length ? errs : lines.slice(-3)).join(' ')), 400) || '（无输出）'
}

// ask() 的兜底：codex exec，prompt 走 stdin，最后一条回复写到临时文件（-o）再读回。model 是 claude 的模型名，这里换成 GPT 的。
// 环境带 HER_LLM / HER_JOB：万一 codex 的 hooks 跑起来，her 自己的 hook 据此跳过（同 claude -p）
export async function askCodex(prompt, { model, system = '', timeoutMs = 10 * 60000, cwd, bin = resolveCodex(), runFn = run, cfg = fallbackCfg() } = {}) {
  if (!bin) throw new Error('找不到 codex 可执行文件；在 ~/.her/config.json 里设置 llm.fallback.bin')
  fs.mkdirSync(cwd, { recursive: true })
  const outFile = tmpOutFile(cwd, 'codex-last')
  const m = codexModel(model, cfg)
  const t0 = Date.now()
  try {
    try {
      await measured(m,()=>runFn(bin, codexAskArgs({ model: m, effort: cfg.effort, system, outFile }), { input: prompt, timeout: cfg.timeoutMs || timeoutMs, cwd, env: codexEnv(childEnv(), { HER_LLM: '1', HER_JOB: '1' }), group: true }))
    } catch (e) {
      if (e.suspended) throw e
      throw new Error(`codex exec 失败（${e.code === 'TIMEOUT' ? '超时' : `exit ${e.code}`}）：${codexError(e.stderr || e.message)}`)
    }
    const text = fs.readFileSync(outFile, 'utf8').trim()
    if (!text) throw new Error('codex exec 没有输出')
    log(`llm codex ${m} ${prompt.length} chars → ${text.length} chars, ${((Date.now() - t0) / 1000).toFixed(0)}s`)
    return text
  } finally { try { fs.unlinkSync(outFile) } catch {} }
}

// codex 已登录？（her status 用）`codex login status` 成功退出 = 已登录
export async function codexLoginStatus({ bin = resolveCodex(), runFn } = {}) {
  if (!bin) return { ok: false, text: '找不到 codex' }
  try {
    const r = await (runFn || run)(bin, ['login', 'status'], { timeout: 15000, env: codexEnv() })
    return { ok: true, text: oneLine(`${r.stdout} ${r.stderr}`) || '已登录' }
  } catch (e) { return { ok: false, text: clip(oneLine(redact(e.stderr || e.message)), 160) } }
}

// ---------------- 故障提醒 ----------------
// 状态：{ outage, since, lastAt, lastReason, lastWhere, count, alertedAt, recoveredAt }。多个进程（tick 的任务、chat 守护进程）都会写，读-改-写加短锁。
// alertedAt = 上一张故障卡片真的发出去的时刻（发失败会撤回）；去重按它算，跨故障也算：中转时好时坏（一会儿 400 一会儿正常）时
// 每 alertEveryHours 最多一张故障卡片；恢复卡片只在这次故障的卡片发出去过时才发。
// 恢复要"安静"一段时间：距最近一次兜底不到 recoverQuietMin（默认 10 分钟）的 claude 成功不算恢复（时好时坏时不来回切）。
// HER_OFFLINE=1（测试）、HER_NO_SEND=1（her run --dry-run、her chat --no-send）都不发
const offline = () => process.env.HER_OFFLINE === '1' || process.env.HER_NO_SEND === '1'
const lockOf = (file) => `${file}.lock`
export const loadFallbackState = (file = FALLBACK_STATE) => readJSON(file, {}) || {}

function mutate(file, fn) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  return withLockSync(lockOf(file), () => {
    const st = loadFallbackState(file)
    const r = fn(st)
    writeFileAtomic(file, JSON.stringify(st, null, 2) + '\n', 0o600)
    return r
  })
}

async function defaultSend(title, md, template) {
  const { sendCard } = await import('../../tools/feishu/feishu.mjs')
  return sendCard(title, md, { template, uuidSalt: `llm-fallback-${Date.now()}` })
}

// 发生了一次兜底（不管 codex 答没答上）。返回 'alerted' | 'deduped' | 'silent' | 'failed'（卡片没发出去，alertedAt 撤回，下次再试）。
// send=null：不发（--no-send、测试）；alert=false：只记状态不提醒
export async function noteFallback(reason, { where = 'ask', file = FALLBACK_STATE, now = Date.now(), send = offline() ? null : defaultSend, alert = true, everyHours = fallbackCfg().alertEveryHours ?? 6 } = {}) {
  let due = false, fresh = false, since = now, count = 1, prevAlertedAt = null
  try {
    mutate(file, (st) => {
      fresh = !st.outage
      if (fresh) { st.outage = true; st.since = now; st.count = 0 }
      st.count = (st.count || 0) + 1
      Object.assign(st, { lastAt: now, lastReason: clip(reason, 300), lastWhere: where })
      prevAlertedAt = st.alertedAt ?? null
      due = !!send && alert && (st.alertedAt == null || now - st.alertedAt >= everyHours * 3600000)
      if (due) st.alertedAt = now // 先占住（别的进程同时兜底时不重复发），发失败再撤回
      since = st.since; count = st.count
    })
  } catch (e) { log(`兜底状态写入失败：${e.message}`); return 'silent' }
  log(`⚠️ claude 不可用（${where}），改用 GPT：${clip(reason, 200)}`)
  if (!due) return send && alert ? 'deduped' : 'silent'
  const md = `${clip(redact(reason), 300)}\n\n后台任务和飞书私聊暂时由 GPT（codex：${fallbackCfg().big} / ${fallbackCfg().small}）回答；中转恢复后自动切回，会再通知一次。${fresh ? '' : `\n\n（故障从 ${localStamp(new Date(since))} 持续至今，已兜底 ${count} 次）`}`
  try {
    await send(`Claude 中转不可用，已切到 GPT：${clip(oneLine(redact(reason)), 60)}`, md, 'orange')
    return 'alerted'
  } catch (e) {
    log(`兜底提醒卡片没发出去（下次兜底再试）：${redact(e.message)}`)
    try { mutate(file, (st) => { if (st.alertedAt === now) { if (prevAlertedAt == null) delete st.alertedAt; else st.alertedAt = prevAlertedAt } }) } catch {}
    return 'failed'
  }
}

// claude 正常答了一次：故障中、且距最近一次兜底已安静 quietMin 分钟就标记恢复；这次故障的卡片发出去过才发恢复卡片。不在故障中只读一次小文件
export async function noteClaudeOk({ file = FALLBACK_STATE, now = Date.now(), send = offline() ? null : defaultSend, quietMin = fallbackCfg().recoverQuietMin ?? 10 } = {}) {
  const cur = loadFallbackState(file)
  if (!cur.outage) return 'none'
  if (now - (cur.lastAt || 0) < quietMin * 60000) return 'pending'
  let alerted = false, since = null, count = 0
  try {
    const changed = mutate(file, (st) => {
      if (!st.outage || now - (st.lastAt || 0) < quietMin * 60000) return false
      alerted = st.alertedAt != null && st.alertedAt >= (st.since || 0)
      since = st.since; count = st.count || 0
      Object.assign(st, { outage: false, recoveredAt: now })
      return true
    })
    if (!changed) return 'none'
  } catch (e) { log(`兜底状态写入失败：${e.message}`); return 'none' }
  const mins = since ? Math.round((now - since) / 60000) : null
  log(`claude 已恢复${mins != null ? `（故障约 ${mins} 分钟，兜底 ${count} 次）` : ''}`)
  if (!alerted || !send) return 'recovered'
  try { await send('Claude 已恢复', `中转恢复正常，已切回 Claude。${mins != null ? `故障约 ${mins} 分钟，期间 GPT 兜底 ${count} 次。` : ''}`, 'green') } catch (e) { log(`恢复卡片没发出去：${redact(e.message)}`) }
  return 'recovered'
}

// codex 没有开关能不加载全局说明（$CODEX_HOME/AGENTS.md，--ignore-user-config 也照样带），每次兜底都会发给 OpenAI：
// 里面像密钥的行（JWT、sk-/gh*_/xox*- token、AWS key）在 her status 里提醒。返回行号
const SECRET_LIKE = /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|\bsk-[A-Za-z0-9_-]{20,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bxox[abprs]-[A-Za-z0-9-]{10,}|\bAKIA[0-9A-Z]{16}\b/
export const codexAgentsFile = () => path.join(process.env.CODEX_HOME || path.join(HOME, '.codex'), 'AGENTS.md')
export function codexInstructionSecrets(file = codexAgentsFile()) {
  let text = ''
  try { text = fs.readFileSync(file, 'utf8') } catch { return [] }
  return text.split('\n').flatMap((l, i) => (SECRET_LIKE.test(l) ? [i + 1] : []))
}

// her status 用的一行
export function fallbackStatusLine({ st = loadFallbackState(), bin = resolveCodex(), login = null, cfg = fallbackCfg(), fmt = (ms) => localStamp(new Date(ms)), secretLines = codexInstructionSecrets() } = {}) {
  if (!cfg.enabled) return 'GPT 兜底：未启用（llm.fallback.enabled）'
  const parts = [`GPT 兜底：${bin || '找不到 codex'}（大 ${cfg.big}，小 ${cfg.small}，effort ${cfg.effort || '默认'}）`]
  if (login) parts.push(login.ok ? `已登录（${login.text}）` : `不可用：${login.text}`)
  parts.push(st.outage ? `⚠️ 当前 claude 故障中（${fmt(st.since)} 起，兜底 ${st.count || 0} 次）` : st.lastAt ? '当前未兜底' : '从未兜底')
  if (st.lastAt) parts.push(`上次兜底 ${fmt(st.lastAt)}（${st.lastWhere || '?'}）：${clip(st.lastReason || '', 120)}`)
  if (secretLines?.length) parts.push(`⚠️ ${codexAgentsFile().replace(HOME, '~')} 第 ${secretLines.join('、')} 行像密钥：每次 GPT 兜底都会随全局说明发给模型，删掉并吊销`)
  return parts.join('，')
}
