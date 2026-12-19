// 子进程的共用部分：util.run（claude -p、codex exec、gh、lark-cli…）和 tools/work/runner.mjs 的流式 claude / codex 共用。
// 在 PATH 里找可执行文件、去掉外层会话注入的环境变量、按进程组终止（SIGTERM → 宽限后 SIGKILL）、墙钟超时、临时输出文件名。
// 不 import util.mjs（util.run 要用这里的函数，避免循环依赖）
import fs from 'node:fs'
import path from 'node:path'

// PATH 里第一个可执行的 name（返回软链接路径本身：claude 自动升级后旧版本文件会被删）；找不到返回 null
export function findOnPath(name, PATH = process.env.PATH || '') {
  for (const dir of PATH.split(':')) {
    if (!dir) continue
    const p = path.join(dir, name)
    try { fs.accessSync(p, fs.constants.X_OK); return p } catch {}
  }
  return null
}

// 外层 Claude Code 会话注入的变量（会让子进程以为自己是嵌套会话）：三处（llm / runner / fallback）各自再加自己的
export const OUTER_SESSION_ENV = 'CLAUDECODE|CLAUDE_PID|CLAUDE_EFFORT|AI_AGENT'
// 复制一份 env，去掉键名匹配任一正则的
export function withoutEnv(env, ...patterns) {
  const out = { ...env }
  for (const k of Object.keys(out)) if (patterns.some((re) => re.test(k))) delete out[k]
  return out
}

// 终止器：term() 给进程组（detached 起的子进程，组号 = pid）发 SIGTERM，graceMs 后 SIGKILL；group=false 或组已不在时只杀子进程本身。
// reap()：主进程退出后，把组里还活着的子孙（后台 Bash、MCP…）一并 SIGKILL
export function terminator(child, { group = true, graceMs = 5000 } = {}) {
  let hard = null
  const kill = (sig) => {
    if (group) { try { process.kill(-child.pid, sig); return } catch {} }
    try { child.kill(sig) } catch {}
  }
  return {
    kill,
    term() { kill('SIGTERM'); hard = setTimeout(() => kill('SIGKILL'), graceMs) },
    reap() { clearTimeout(hard); if (group) { try { process.kill(-child.pid, 'SIGKILL') } catch {} } },
  }
}

// 墙钟超时：setTimeout 按单调时钟走（笔记本睡眠期间不走），另外每 watchMs 用 clock 对一次墙钟，醒来发现已超过就立即到期。
// ms ≤ 0 = 不限时。onExpire 可能被调多次，由调用方去重
export function deadline(ms, onExpire, { clock = Date.now, watchMs = 5000 } = {}) {
  const t0 = clock()
  if (!(ms > 0)) return { clear() {}, elapsed: () => clock() - t0 }
  const timer = setTimeout(onExpire, ms)
  const watch = setInterval(() => { if (clock() - t0 >= ms) onExpire() }, Math.min(watchMs, ms))
  return { clear() { clearTimeout(timer); clearInterval(watch) }, elapsed: () => clock() - t0 }
}

// codex -o 之类的一次性输出文件：dir/<prefix>-<pid>-<毫秒>-<随机>.txt
export const tmpOutFile = (dir, prefix) => path.join(dir, `${prefix}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`)
