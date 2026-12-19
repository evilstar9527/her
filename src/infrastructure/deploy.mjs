// her deploy：开发目录（~/her）和线上运行的代码分开。线上一律跑 ~/.her/app（~/her 的 git worktree，detached 在某个提交上）：
// launchd（tick / chat / caffeinate）、~/.local/bin/her wrapper（Claude Code hooks、mcp-bridge 的 brain-mcp / mail-mcp 启动脚本都经它）、
// ~/.claude.json 的 brain MCP。在 ~/her 里改代码、跑测试都不会影响正在跑的 her，直到 her deploy。
// 流程：~/her HEAD → 在 ~/.her/deploy-stage（另一个 worktree）跑离线测试 → 通过才把 ~/.her/app 切到这个提交 →
// 用 app 里的 scripts/install.sh --no-load 重写 plist / wrapper / brain MCP → 重载 tick（和 caffeinate，plist 变了才载）→
// 重启 mcp-bridge 的常驻 MCP（mail 是常驻 HTTP 服务）→ her chat 没有运行中 / 排队的任务时重启；等 waitMin 分钟还忙就留一个
// 待重启标记（restart-pending.json），守护进程空闲时自己派 her deploy --restart-chat 重启。
// Codex 不用改：~/.codex/config.toml / hooks.json 里没有 her 的条目（AGENTS.md 由 her tick 的 sync-codex 写，不含路径）。
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { HOME, STATE_DIR, LOG_DIR } from './config.mjs'
import { childEnv, clip, log, readJSON, redact, run, writeFileAtomic } from './util.mjs'
import { acquireLock } from './scheduler/state.mjs'

export const REPO_DIR = process.env.HER_REPO || path.join(HOME, 'her')
export const APP_DIR = path.join(STATE_DIR, 'app')
export const STAGE_DIR = path.join(STATE_DIR, 'deploy-stage')
export const DEPLOY_FILE = path.join(STATE_DIR, 'deploy.json') // { sha, at, repo, prev }
export const RESTART_FLAG = path.join(STATE_DIR, 'chat', 'restart-pending.json') // { sha, at }：守护进程空闲时重启
export const LABELS = { tick: 'org.example.her', chat: 'org.example.her.chat', caffeinate: 'org.example.her.caffeinate' }
export const MCP_AGENTS = ['org.example.tb-mcp.brain', 'org.example.tb-mcp.mail'] // mcp-bridge 的常驻 MCP：经 wrapper 起 her，要重启才用上新代码
const CHAT_STATE = path.join(STATE_DIR, 'chat', 'state.json')
const AGENTS_DIR = path.join(HOME, 'Library', 'LaunchAgents')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const out = (s) => s.stdout.trim()

// her chat 忙不忙：看它持久化的状态（运行中 = 还没发出最终结果的任务，排队 = 还没开始的）。守护进程没在跑（锁里的 pid 不在）= 不忙
const CHAT_LOCK = path.join(STATE_DIR, 'chat', 'daemon.lock')
const pidAlive = (pid) => { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }
export function chatBusy(file = CHAT_STATE, { lockFile = CHAT_LOCK, alive = pidAlive } = {}) {
  const pid = readJSON(lockFile, null)?.pid
  if (!pid || !alive(pid)) return { running: 0, queued: 0 }
  const st = readJSON(file, null)
  return { running: st?.running?.length || 0, queued: st?.queue?.length || 0 }
}

// launchd 操作（gui/<uid> 域）。reload = bootout + bootstrap：plist 改过（路径变了）也能生效；bootout 是异步的，bootstrap 失败就重试（同 install.sh）
export function launchd({ sh = run, uid = process.getuid(), agentsDir = AGENTS_DIR, wait = sleep } = {}) {
  const target = (label) => `gui/${uid}/${label}`
  return {
    async loaded(label) { try { await sh('launchctl', ['print', target(label)], { timeout: 15000 }); return true } catch { return false } },
    async reload(label) {
      try { await sh('launchctl', ['bootout', target(label)], { timeout: 30000 }) } catch {}
      for (let i = 1; ; i++) {
        try { await sh('launchctl', ['bootstrap', `gui/${uid}`, path.join(agentsDir, `${label}.plist`)], { timeout: 30000 }); return } catch (e) { if (i >= 10) throw e }
        await wait(2000)
      }
    },
    async kickstart(label) { await sh('launchctl', ['kickstart', '-k', target(label)], { timeout: 30000 }) },
  }
}

const readText = (f) => { try { return fs.readFileSync(f, 'utf8') } catch { return null } }

// 现在部署的是哪个提交（her status 用）：{ app, head, behind, pendingRestart }，查不到的是 null
export async function deployStatus({ repo = REPO_DIR, app = APP_DIR, sh = run, flag = RESTART_FLAG } = {}) {
  const rev = async (dir, ref = 'HEAD') => { try { return out(await sh('git', ['-C', dir, 'rev-parse', ref], { timeout: 15000 })) } catch { return null } }
  const appSha = fs.existsSync(path.join(app, '.git')) ? await rev(app) : null
  const head = await rev(repo)
  let behind = null
  if (appSha && head && appSha !== head) { try { behind = Number(out(await sh('git', ['-C', repo, 'rev-list', '--count', `${appSha}..${head}`], { timeout: 15000 }))) } catch {} }
  return { app: appSha, head, behind, pendingRestart: readJSON(flag, null) }
}

export function deployStatusLine(s, { app = APP_DIR } = {}) {
  const short = (x) => (x ? x.slice(0, 7) : '—')
  const where = app.replace(HOME, '~')
  if (!s.app) return `部署：还没部署（线上仍跑开发目录 ${REPO_DIR.replace(HOME, '~')}）；her deploy 部署 HEAD ${short(s.head)}`
  const diff = s.app === s.head ? '与 HEAD 一致' : `HEAD ${short(s.head)}${s.behind != null ? `，落后 ${s.behind} 个提交` : ''}，her deploy 更新`
  return `部署：${where} ${short(s.app)}（${diff}）${s.pendingRestart ? `；her chat 待重启（${short(s.pendingRestart.sha)}，空闲时自动）` : ''}`
}

// 部署。依赖都可注入（测试用假的 sh / launchd，不碰真实的 launchd、~/.claude.json）
export async function deploy({
  repo = REPO_DIR, app = APP_DIR, stage = STAGE_DIR, sh = run, ld = launchd({ sh }), print = console.log,
  testFiles = [], waitMin = 10, pollMs = 15000, wait = sleep, now = Date.now, chatState = CHAT_STATE, flag = RESTART_FLAG, deployFile = DEPLOY_FILE,
  agentsDir = AGENTS_DIR, mcpAgents = MCP_AGENTS, chatLock = CHAT_LOCK, alive = pidAlive, lockFile = path.join(STATE_DIR, 'locks', 'deploy.lock'), testTimeoutMs = 10 * 60000,
} = {}) {
  const release = acquireLock(lockFile)
  if (!release) throw new Error('已有 her deploy 在跑')
  try {
    const git = (dir, ...args) => sh('git', ['-C', dir, ...args], { timeout: 120000 })
    const sha = out(await git(repo, 'rev-parse', 'HEAD'))
    if (out(await git(repo, 'status', '--porcelain'))) print(`注意：${repo} 有没提交的改动，不会部署（只部署 HEAD）`)
    const prev = fs.existsSync(path.join(app, '.git')) ? out(await git(app, 'rev-parse', 'HEAD')) : null
    print(`部署 ${sha.slice(0, 7)}${prev ? `（当前 ${prev.slice(0, 7)}）` : '（第一次）'}`)

    // 1. 在 stage worktree 里对这个提交跑离线测试（不在 ~/her 里跑：那里可能有没提交的改动）
    const checkout = async (dir) => {
      if (fs.existsSync(path.join(dir, '.git'))) {
        if (out(await git(dir, 'status', '--porcelain'))) throw new Error(`${dir} 有本地改动，保留现场，未切换`)
        await git(dir, 'checkout', '-q', '--detach', sha)
      }
      else { fs.mkdirSync(path.dirname(dir), { recursive: true }); await git(repo, 'worktree', 'add', '-q', '--detach', dir, sha) }
    }
    await checkout(stage)
    print('跑离线测试…')
    try {
      const checks=new Set(testFiles)
      if(checks.size&&fs.existsSync(path.join(stage,'test/runtime-contract.test.mjs')))
        checks.add('test/runtime-contract.test.mjs')
      await sh(process.execPath, ['--test', '--test-concurrency=2', ...checks], { cwd: stage, timeout: testTimeoutMs, env: childEnv({ HER_OFFLINE: '1' }) })
    } catch (e) {
      const tail = String(e.stdout || '').split('\n').filter((l) => /^(✖|ℹ (pass|fail))/.test(l)).slice(0, 20).join('\n')
      throw new Error(`测试没通过，没有部署（线上仍是 ${prev ? prev.slice(0, 7) : '开发目录'}）：\n${redact(tail || clip(e.message, 800))}`)
    }
    print('✓ 测试通过')

    // 2. app worktree 切到这个提交；用它自己的 install.sh 重写 plist / wrapper / brain MCP（不加载、不跑 her status、不写 AGENTS.md）
    const install = (dir) => sh('/bin/bash', [path.join(dir, 'scripts', 'install.sh'), '--no-load', '--no-codex', '--no-status'], { timeout: 180000 })
    await checkout(app)
    try {
      print(`✓ ${app} → ${sha.slice(0, 7)}`)
      const plists = Object.values(LABELS).map((l) => path.join(agentsDir, `${l}.plist`))
      const before = plists.map(readText)
      await install(app)
      print('✓ plist、~/.local/bin/her、brain MCP 已指向 app')
      const changed = Object.fromEntries(Object.values(LABELS).map((l, i) => [l, readText(plists[i]) !== before[i]]))

      // 3. 重载：tick 每次都重载（RunAtLoad 会立刻跑一次 tick，到点的任务才会跑）；caffeinate 只在 plist 变了时；mcp-bridge 的 MCP 重启
      await ld.reload(LABELS.tick)
      if (changed[LABELS.caffeinate]) await ld.reload(LABELS.caffeinate)
      for (const label of mcpAgents) if (await ld.loaded(label)) await ld.kickstart(label)
      print(`✓ 已重载 tick${changed[LABELS.caffeinate] ? '、caffeinate' : ''}，已重启 ${mcpAgents.join('、')}（在跑的）`)

      // 4. her chat：空闲才重启；等不到就留标记
      let chat = 'restarted'
      // 已部署的守护进程能判断语音、合入、交接等内存中的任务。让它自己选安全的重启时机。
      const pid = readJSON(chatLock, null)?.pid
      if (prev && pid && alive(pid) && readJSON(chatState, null)?.supportsIdleRestart) {
        writeFileAtomic(flag, JSON.stringify({ sha, at: now() }) + '\n')
        chat = 'pending'
        for (const t0 = now(); now() - t0 < waitMin * 60000;) {
          await wait(pollMs)
          const next = readJSON(chatLock, null)?.pid
          if (next && next !== pid && alive(next)) { chat = 'restarted'; break }
        }
      } else for (const t0 = now(); ;) {
        const b = chatBusy(chatState, { lockFile: chatLock, alive })
        if (!b.running && !b.queued) { try { fs.unlinkSync(flag) } catch {} ; await ld.reload(LABELS.chat); break }
        if (now() - t0 >= waitMin * 60000) {
          fs.mkdirSync(path.dirname(flag), { recursive: true })
          writeFileAtomic(flag, JSON.stringify({ sha, at: now() }) + '\n')
          chat = 'pending'
          break
        }
        print(`her chat 有 ${b.running} 个任务在跑、${b.queued} 个排队，等它空闲…`)
        await wait(pollMs)
      }
      print(chat === 'restarted' ? '✓ her chat 已重启' : `her chat 等了 ${waitMin} 分钟还在忙：已留待重启标记，空闲时自动重启`)

      writeFileAtomic(deployFile, JSON.stringify({ sha, at: now(), repo, prev }, null, 2) + '\n')
      log(`deploy：${prev ? prev.slice(0, 7) : '—'} → ${sha.slice(0, 7)}，chat ${chat}`)
      return { sha, prev, chat, changed }
    } catch (error) {
      try {
        if (prev) await git(app, 'checkout', '-q', '--detach', prev)
        await install(prev ? app : repo)
        for (const label of [LABELS.tick, LABELS.caffeinate]) await ld.reload(label)
        for (const label of mcpAgents) if (await ld.loaded(label)) await ld.kickstart(label)
        if (!(await ld.loaded(LABELS.chat))) await ld.reload(LABELS.chat)
      } catch (rollback) { throw new AggregateError([error, rollback], `部署及恢复失败：${error.message} / ${rollback.message}`) }
      throw error
    }
  } finally { release() }
}

// 守护进程空闲时调：派一个脱离进程组的 her deploy --restart-chat（bootout 会杀掉 chat 自己，所以不能在 chat 进程里做）
export function spawnRestartChat({ spawnFn = spawn, app = APP_DIR } = {}) {
  fs.mkdirSync(LOG_DIR, { recursive: true })
  const fd = fs.openSync(path.join(LOG_DIR, 'deploy.log'), 'a')
  try {
    const child = spawnFn(process.execPath, [path.join(app, 'bin', 'her'), 'deploy', '--restart-chat'], { detached: true, stdio: ['ignore', fd, fd], env: process.env, cwd: STATE_DIR })
    child.unref()
    return child.pid
  } finally { fs.closeSync(fd) }
}

export async function deployCommand(argv = []) {
  if (argv[0] === '--restart-chat') { await launchd().reload(LABELS.chat); log('deploy：her chat 已重启（待重启标记）'); return 0 }
  if (argv[0] === 'status') { console.log(deployStatusLine(await deployStatus())); return 0 }
  const i = argv.indexOf('--wait')
  const waitMin = i >= 0 ? Number(argv[i + 1]) : 10
  if (!(waitMin >= 0)) throw new Error('用法：her deploy [--wait <分钟>] | her deploy status')
  const r = await deploy({ waitMin })
  console.log(`完成：${r.prev ? r.prev.slice(0, 7) : '—'} → ${r.sha.slice(0, 7)}`)
  return 0
}
