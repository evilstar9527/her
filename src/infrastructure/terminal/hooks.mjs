// Claude Code hooks（由 scripts/install.sh 合并进 ~/.claude/settings.json）：
//   SessionStart → her hook session-start：输出 hookSpecificOutput.additionalContext = her context --for terminal（只读本地文件，<1 秒）
//   SessionEnd   → her hook session-end：立刻 detach 一个后台 her handoff 把会话写回 brain/journal，自身毫秒级返回 0（hook 不能阻塞退出）
// her 自己的运行（HER_CHAT=1 / HER_JOB=1 / cwd 在 ~/.her/run 下）、非交互会话（CLAUDE_CODE_ENTRYPOINT 不在
// config.handoff.entrypoints：claude -p、Agent SDK、其他工具起的）、临时目录里的会话一律跳过（见 handoff.excluded）。
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { HER_BIN, LOG_DIR } from '../config.mjs'
import { excluded } from './handoff.mjs'
import { buildContext, LIMITS } from './context.mjs'
import { log, localDate } from '../util.mjs'


export async function readStdin(input = process.stdin, timeoutMs = 500) {
  if (input.isTTY) return ''
  let s = ''
  let t
  await Promise.race([
    (async () => { for await (const c of input) s += c })(),
    new Promise((r) => { t = setTimeout(r, timeoutMs) }), // Claude Code 写完就关 stdin；万一没关也别卡住
  ])
  clearTimeout(t)
  return s
}
const parse = (raw) => { try { const j = JSON.parse(raw); return j && typeof j === 'object' ? j : {} } catch { return {} } }

// 后台执行 her handoff：detached + unref，stdout/stderr 进日志文件
export function spawnDetached(args, { logFile = path.join(LOG_DIR, `hook-${localDate()}.log`), env = process.env } = {}) {
  fs.mkdirSync(path.dirname(logFile), { recursive: true })
  const fd = fs.openSync(logFile, 'a')
  try {
    const child = spawn(process.execPath, [HER_BIN, ...args], { detached: true, stdio: ['ignore', fd, fd], env: { ...env, HER_QUIET: '1' } })
    child.unref()
    return child.pid
  } finally { fs.closeSync(fd) }
}

// 返回要写到 stdout 的文本（可能为空）。spawnFn 可注入（测试）
export function sessionEnd(raw, { env = process.env, spawnFn = spawnDetached } = {}) {
  const j = parse(raw)
  const why = excluded({ cwd: j.cwd, env })
  if (why) return { action: 'skip', reason: why }
  if (!j.session_id || !j.transcript_path) return { action: 'skip', reason: '缺 session_id / transcript_path' }
  const args = ['handoff', '--transcript', j.transcript_path, '--session', j.session_id, '--source', 'terminal', ...(j.cwd ? ['--cwd', j.cwd] : [])]
  const pid = spawnFn(args, { env })
  return { action: 'spawned', pid, args }
}

export function sessionStart(raw, { env = process.env, contextFn = () => buildContext({ kind: 'terminal', max: LIMITS.terminal }) } = {}) {
  const j = parse(raw)
  if (excluded({ cwd: j.cwd, env })) return ''
  let ctx = ''
  try { ctx = contextFn() } catch (e) { log(`hook session-start：组装情境失败：${e.message}`); return '' }
  if (!ctx) return ''
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: ctx.slice(0, LIMITS.terminal) } })
}

// her hook <event>：任何异常都不能让 Claude Code 报错或卡住，一律返回 0
export async function hookCommand([event], { input = process.stdin, out = process.stdout, env = process.env } = {}) {
  try {
    const raw = await readStdin(input)
    if (event === 'session-start') { const s = sessionStart(raw, { env }); if (s) out.write(s + '\n'); return 0 }
    if (event === 'guard') { // her chat 会话的 PreToolUse 守卫（见 tools/work/guard.mjs）：拒绝时输出 deny JSON，放行时什么都不输出
      const { guardDecision } = await import('../../tools/work/guard.mjs')
      const d = guardDecision(parse(raw))
      if (d) { out.write(JSON.stringify(d) + '\n'); log(`hook guard：拒绝 ${parse(raw).tool_name}（${d.hookSpecificOutput.permissionDecisionReason.slice(0, 60)}）`) }
      return 0
    }
    if (event === 'session-end') {
      const r = sessionEnd(raw, { env })
      if (r.action === 'spawned') log(`hook session-end：后台 her handoff pid=${r.pid}（${r.args[4]?.slice(0, 8)}）`)
      return 0
    }
    log(`her hook：未知事件 ${event}`)
  } catch (e) { log(`her hook ${event} 失败：${e.message}`) }
  return 0
}
