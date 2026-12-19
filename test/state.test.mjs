import '../scripts/test-env.mjs' // 必须第一个：隔离 HER_HOME / HER_BRAIN
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { load, save, update, recordSuccess, recordFailure, attemptsOn, acquireLock } from '../src/infrastructure/scheduler/state.mjs'
import { parseDump, quoteForSecurity } from '../src/infrastructure/secrets.mjs'
import { parseArgs } from '../src/cli.mjs'
import { extractJSON, claudeArgs, llmEnv, settingsAuthEnv, describeClaudeFailure, LLMAuthError } from '../src/infrastructure/models/llm.mjs'
import { redact } from '../src/infrastructure/util.mjs'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'her-state-'))

test('state 原子读写、成功/失败计数', () => {
  const file = path.join(tmp(), 'state.json')
  const st = load(file)
  assert.deepEqual(st, { jobs: {} })
  assert.deepEqual(recordFailure(st, 'todo', { date: '2026-12-11', at: 'x', error: 'boom', now: 100 }), { date: '2026-12-11', since: 100, count: 1, lastAt: 100 })
  assert.deepEqual(recordFailure(st, 'todo', { date: '2026-12-11', at: 'x', error: 'boom', now: 200 }), { date: '2026-12-11', since: 100, count: 2, lastAt: 200 })
  assert.equal(attemptsOn(st, 'todo', '2026-12-11'), 2)
  assert.equal(attemptsOn(st, 'todo', '2026-12-12'), 0)
  assert.equal(recordFailure(st, 'todo', { date: '2026-12-12', at: 'x', error: 'boom', now: 300 }).count, 1)
  recordSuccess(st, 'todo', { date: '2026-12-12', at: 'y', watermark: 'w' })
  save(st, file)
  const back = load(file)
  assert.equal(back.jobs.todo.lastSuccessDate, '2026-12-12')
  assert.equal(back.jobs.todo.watermark, 'w')
  assert.equal(back.jobs.todo.lastError, null)
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['state.json'])
})

test('update：重新读盘后只改当前任务，不覆盖别人的更新', () => {
  const file = path.join(tmp(), 'state.json')
  const stale = load(file) // tick 开始时的快照
  update((st) => recordSuccess(st, 'todo', { date: '2026-12-11', at: 'a', watermark: 'w1' }), file) // 期间手动 her run todo
  update((st) => recordSuccess(st, 'repo-digest', { date: '2026-12-11', at: 'b', watermark: 'w2' }), file) // tick 记录自己的
  const back = load(file)
  assert.equal(back.jobs.todo.watermark, 'w1')
  assert.equal(back.jobs['repo-digest'].watermark, 'w2')
  assert.deepEqual(stale, { jobs: {} })
  assert.equal(update((st) => recordFailure(st, 'todo', { date: 'd', at: 'x', error: 'e' }), file).count, 1)
})

test('文件锁：重复获取失败、释放后可再获取、死进程的锁被接管、活进程的旧锁不接管', () => {
  const file = path.join(tmp(), 'tick.lock')
  const release = acquireLock(file)
  assert.ok(release)
  assert.equal(acquireLock(file), null)
  release()
  assert.ok(!fs.existsSync(file))
  fs.writeFileSync(file, JSON.stringify({ pid: 999999, at: Date.now() }))
  const r2 = acquireLock(file)
  assert.ok(r2)
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).pid, process.pid)
  r2()
  fs.writeFileSync(file, JSON.stringify({ pid: process.ppid, at: Date.now() - 10 * 3600 * 1000 }))
  let warned = null
  assert.equal(acquireLock(file, { bootMs: 0, onWarn: (h) => { warned = h } }), null) // 持锁进程活着：不接管，只告警
  assert.equal(warned.pid, process.ppid)
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['tick.lock'])
})

test('文件锁：断电/重启后残留的锁（pid 被复用、早于开机、是自己的 pid、命令行不对）被接管', () => {
  const file = path.join(tmp(), 'daemon.lock')
  const take = (held, opts = {}) => {
    fs.writeFileSync(file, JSON.stringify(held))
    const r = acquireLock(file, opts)
    const ok = !!r && JSON.parse(fs.readFileSync(file, 'utf8')).pid === process.pid
    if (r) r(); else fs.rmSync(file, { force: true })
    return ok
  }
  const now = Date.now()
  assert.equal(take({ pid: process.ppid, at: now - 60000 }, { bootMs: now - 30000 }), true) // 记录早于本次开机
  assert.equal(take({ pid: process.pid, at: now }, { bootMs: 0 }), true) // 自己的 pid 但不是自己拿的
  assert.equal(take({ pid: process.ppid, at: now }, { bootMs: 0, cmd: /\bher\b.*\bchat\b/, commandOf: () => '/usr/sbin/cfprefsd agent' }), true)
  assert.equal(take({ pid: process.ppid, at: now }, { bootMs: 0, cmd: /\bher\b.*\bchat\b/, commandOf: () => '/opt/homebrew/bin/node /Users/x/her/bin/her chat' }), false)
  assert.equal(take({ pid: process.ppid, at: now }, { bootMs: 0 }), false) // 活着、开机后、不查命令行：不接管
})

test('钥匙串 dump 解析只列本项目条目、不含值；security -i 引号转义', () => {
  const dump = `keychain: "/Users/x/login.keychain-db"\nclass: "genp"\nattributes:\n    "acct"<blob>="cli_aa"\n    "svce"<blob>="local-assistant.feishu"\nkeychain: "/Users/x/login.keychain-db"\nclass: "genp"\nattributes:\n    "acct"<blob>="me"\n    "svce"<blob>="other.app"\n`
  assert.deepEqual(parseDump(dump), [{ service: 'feishu', account: 'cli_aa' }])
  assert.equal(quoteForSecurity('a b"c\\d'), '"a b\\"c\\\\d"')
})

test('parseArgs', () => {
  assert.deepEqual(parseArgs(['run', 'todo', '--dry-run', '--date', '2026-12-11']), { _: ['run', 'todo'], dryRun: true, date: '2026-12-11' })
  assert.equal(parseArgs(['run', 'todo', '--date=2026-12-11']).date, '2026-12-11')
  assert.throws(() => parseArgs(['--date', '12/11']), /YYYY-MM-DD/)
})

test('extractJSON 容忍围栏和前后文字', () => {
  assert.deepEqual(extractJSON('{"a":1}'), { a: 1 })
  assert.deepEqual(extractJSON('好的：\n```json\n[1,2]\n```\n以上'), [1, 2])
  assert.deepEqual(extractJSON('结果是 {"items":[{"x":"}"}]} 完'), { items: [{ x: '}' }] })
  assert.throws(() => extractJSON('没有'), /没有 JSON/)
})

test('llmEnv：从 settings.json 注入认证变量（launchd 环境里没有），去掉模型别名映射', () => {
  const dir = tmp()
  const settings = path.join(dir, 'settings.json')
  const fixtureToken = globalThis.crypto.randomUUID()
  fs.writeFileSync(settings, JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: fixtureToken, ANTHROPIC_BASE_URL: 'https://relay.example', ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-opus-5-5', FOO: 'bar' }, hooks: {} }))
  assert.deepEqual(Object.keys(settingsAuthEnv(settings)).sort(), ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL'])
  assert.deepEqual(settingsAuthEnv(path.join(dir, 'missing.json')), {})
  process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = 'claude-opus-5-5'
  process.env.ANTHROPIC_MODEL = 'x'
  const env = llmEnv({ settingsFile: settings })
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, fixtureToken)
  assert.equal(env.ANTHROPIC_BASE_URL, 'https://relay.example')
  assert.equal(env.ANTHROPIC_DEFAULT_SONNET_MODEL, undefined)
  assert.equal(env.ANTHROPIC_MODEL, undefined)
  assert.equal(env.FOO, process.env.FOO)
  assert.equal(redact(`x ${fixtureToken} y`), 'x [密钥已隐去] y') // token 登记到脱敏表
  delete process.env.ANTHROPIC_DEFAULT_SONNET_MODEL; delete process.env.ANTHROPIC_MODEL
})

test('claude 失败信息：解析 stdout 的 JSON，展示 result/terminal_reason，认证错误给提示且不重试', () => {
  const stdout = JSON.stringify({ duration_api_ms: 0, subagent_stats: { a: 'x'.repeat(500) }, is_error: true, result: 'Not logged in · Please run /login', terminal_reason: 'api_error' })
  const e = describeClaudeFailure({ code: 1, stdout })
  assert.ok(e instanceof LLMAuthError)
  assert.match(e.message, /exit 1.*Not logged in.*api_error.*认证配置未加载/)
  const e2 = describeClaudeFailure({ code: 1, stdout: 'garbage', stderr: 'boom' })
  assert.ok(!(e2 instanceof LLMAuthError))
  assert.match(e2.message, /boom/)
  assert.match(describeClaudeFailure({ code: 'TIMEOUT' }).message, /超时/)
  // 超时且一个字都没输出 = 连不上（Clash 接下了连接但一直没有响应）：按断网处理；有输出的超时不算
  assert.equal(describeClaudeFailure({ code: 'TIMEOUT' }).network, true)
  assert.equal(describeClaudeFailure({ code: 'TIMEOUT', stdout: JSON.stringify({ result: '写了一半', subtype: 'error_during_execution' }) }).network, undefined)
  assert.equal(describeClaudeFailure({ code: 1 }).network, undefined)
})

test('claude 参数：无工具、无会话持久化、无 MCP；环境去掉嵌套会话变量', () => {
  const a = claudeArgs({ model: 'sonnet', system: 's' })
  for (const f of ['-p', '--no-session-persistence', '--strict-mcp-config', '--tools']) assert.ok(a.includes(f))
  assert.equal(a[a.indexOf('--tools') + 1], '')
  process.env.CLAUDECODE = '1'
  process.env.CLAUDE_CODE_SESSION_ID = 'x'
  const env = llmEnv()
  assert.equal(env.CLAUDECODE, undefined)
  assert.equal(env.CLAUDE_CODE_SESSION_ID, undefined)
  assert.equal(env.HER_LLM, '1')
  assert.ok(env.PATH.includes('/opt/homebrew/bin'))
})
