import '../scripts/test-env.mjs' // 必须第一个：隔离 HER_HOME / HER_BRAIN
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { deploy, deployStatus, deployStatusLine, chatBusy, LABELS } from '../src/infrastructure/deploy.mjs'
import { ChatDaemon } from '../src/core/daemon.mjs'
import { config } from '../src/infrastructure/config.mjs'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'her-deploy-'))
const SHA = 'a'.repeat(40), OLD = 'b'.repeat(40)

// 假的 git / node / install.sh / launchctl：记下调用；worktree add 建 .git，install.sh 写 plist
function fakeEnv({ testsPass = true, head = SHA } = {}) {
  const dir = tmp()
  const p = { repo: path.join(dir, 'repo'), app: path.join(dir, 'app'), stage: path.join(dir, 'stage'), agentsDir: path.join(dir, 'agents'), chatState: path.join(dir, 'chat.json'), chatLock: path.join(dir, 'daemon.lock'), flag: path.join(dir, 'restart.json'), deployFile: path.join(dir, 'deploy.json'), lockFile: path.join(dir, 'deploy.lock') }
  fs.mkdirSync(p.agentsDir, { recursive: true })
  const calls = [], ld = []
  const at = {} // worktree → 提交
  let plistRev = 0
  const sh = async (cmd, args, opts = {}) => {
    calls.push({ cmd, args, cwd: opts.cwd, env: opts.env })
    if (cmd === 'git') {
      const [, dir, sub, ...rest] = args
      if (sub === 'rev-parse') return { stdout: `${dir === p.repo ? head : at[dir]}\n` }
      if (sub === 'status') return { stdout: '' }
      if (sub === 'worktree') { const d = rest[3]; fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, '.git'), 'gitdir: x'); at[d] = rest[4]; return { stdout: '' } }
      if (sub === 'checkout') { at[dir] = rest.at(-1); return { stdout: '' } }
      if (sub === 'rev-list') return { stdout: '3\n' }
    }
    if (cmd === process.execPath) { if (!testsPass) throw Object.assign(new Error('node --test 失败'), { stdout: '✖ 某个测试\nℹ pass 1\nℹ fail 1\n' }); return { stdout: 'ℹ pass 2\n' } }
    if (cmd === '/bin/bash') { plistRev++; for (const l of Object.values(LABELS)) fs.writeFileSync(path.join(p.agentsDir, `${l}.plist`), l === LABELS.caffeinate ? 'same' : `rev ${plistRev}`); return { stdout: '' } }
    throw new Error(`没想到的调用：${cmd} ${args.join(' ')}`)
  }
  const fakeLd = { loaded: async (l) => l.endsWith('mail'), reload: async (l) => { ld.push(`reload ${l}`) }, kickstart: async (l) => { ld.push(`kickstart ${l}`) } }
  const opts = { ...p, sh, ld: fakeLd, print: () => {}, wait: async () => {}, alive: () => true, mcpAgents: ['com.x.tb-mcp.brain', 'com.x.tb-mcp.mail'] }
  return { p, calls, ld, at, opts }
}

test('deploy：第一次 —— stage 里跑离线测试 → 建 app worktree → app 的 install.sh 重写 → 重载 tick / caffeinate、重启在跑的 MCP、chat 空闲就重启', async () => {
  const { p, calls, ld, at, opts } = fakeEnv()
  const r = await deploy(opts)
  assert.equal(r.sha, SHA)
  assert.equal(r.prev, null)
  assert.equal(r.chat, 'restarted')
  const t = calls.find((c) => c.cmd === process.execPath)
  assert.deepEqual(t.args, ['--test', '--test-concurrency=2'])
  assert.equal(t.cwd, p.stage)
  assert.equal(t.env.HER_OFFLINE, '1')
  const iTest = calls.indexOf(t)
  const iApp = calls.findIndex((c) => c.cmd === 'git' && c.args.includes('worktree') && c.args.includes(p.app))
  assert.ok(iApp > iTest, '测试通过后才动 app')
  assert.deepEqual(calls[iApp].args, ['-C', p.repo, 'worktree', 'add', '-q', '--detach', p.app, SHA])
  assert.equal(at[p.app], SHA)
  const inst = calls.find((c) => c.cmd === '/bin/bash')
  assert.deepEqual(inst.args, [path.join(p.app, 'scripts', 'install.sh'), '--no-load', '--no-codex', '--no-status'])
  assert.deepEqual(ld, [`reload ${LABELS.tick}`, `reload ${LABELS.caffeinate}`, 'kickstart com.x.tb-mcp.mail', `reload ${LABELS.chat}`])
  assert.equal(JSON.parse(fs.readFileSync(p.deployFile, 'utf8')).sha, SHA)
})

test('deploy：测试没通过 → 不动 app、不重写、不重载，报错带失败的测试', async () => {
  const { p, calls, ld, opts } = fakeEnv({ testsPass: false })
  await assert.rejects(deploy(opts), /测试没通过[\s\S]*✖ 某个测试/)
  assert.ok(!fs.existsSync(p.app))
  assert.ok(!calls.some((c) => c.cmd === '/bin/bash'))
  assert.deepEqual(ld, [])
  assert.ok(!fs.existsSync(p.deployFile))
})

test('deploy：已有 worktree 用 checkout；chat 一直忙 → 留待重启标记、不重启 chat；plist 没变的 caffeinate 不重载', async () => {
  const { p, calls, ld, opts } = fakeEnv()
  await deploy(opts)
  ld.length = 0
  calls.length = 0
  fs.writeFileSync(p.chatLock, JSON.stringify({ pid: 12345 }))
  fs.writeFileSync(p.chatState, JSON.stringify({ running: [{ messageId: 'om_1' }], queue: [] }))
  let t = 0
  const r = await deploy({ ...opts, waitMin: 10, now: () => t, wait: async () => { t += 4 * 60000 } })
  assert.equal(r.prev, SHA)
  assert.equal(r.chat, 'pending')
  assert.deepEqual(calls.filter((c) => c.cmd === 'git' && c.args.includes('checkout')).map((c) => c.args[1]), [p.stage, p.app])
  assert.deepEqual(ld, [`reload ${LABELS.tick}`, 'kickstart com.x.tb-mcp.mail'])
  assert.equal(JSON.parse(fs.readFileSync(p.flag, 'utf8')).sha, SHA)
  // 守护进程没在跑（锁里的 pid 不在）= 不忙
  assert.deepEqual(chatBusy(p.chatState, { lockFile: p.chatLock, alive: () => false }), { running: 0, queued: 0 })
  assert.deepEqual(chatBusy(p.chatState, { lockFile: p.chatLock, alive: () => true }), { running: 1, queued: 0 })
})

test('deployStatus / deployStatusLine：部署的提交 vs HEAD、待重启', async () => {
  const { p, opts } = fakeEnv()
  assert.match(deployStatusLine(await deployStatus({ repo: p.repo, app: p.app, sh: opts.sh, flag: p.flag }), { app: p.app }), /还没部署.*HEAD aaaaaaa/)
  await deploy(opts)
  assert.match(deployStatusLine(await deployStatus({ repo: p.repo, app: p.app, sh: opts.sh, flag: p.flag }), { app: p.app }), /aaaaaaa（与 HEAD 一致）/)
  const s = { app: OLD, head: SHA, behind: 3, pendingRestart: { sha: SHA } }
  assert.match(deployStatusLine(s, { app: p.app }), /bbbbbbb（HEAD aaaaaaa，落后 3 个提交.*her chat 待重启（aaaaaaa/)
})

test('her chat：有待重启标记时，空闲（无运行中 / 排队 / 交接）才重启一次', async () => {
  const dir = tmp()
  const flag = path.join(dir, 'restart.json')
  let restarts = 0
  const io = { send: async () => [], reply: async () => [] }
  const d = new ChatDaemon({ io, cfg: { ...config.chat, cwd: dir }, stateFile: path.join(dir, 'state.json'), catchUp: false, mcpConfig: false, contextFn: () => '', handoffFn: async () => null, restartFlag: flag, restartFn: () => { restarts++ } })
  assert.equal(d.cap.restart.check(), false) // 没标记
  fs.writeFileSync(flag, '{}')
  d.queue.push({ threadKey: 'x' })
  assert.equal(d.cap.restart.check(), false) // 有排队
  d.queue.length = 0
  d.handoffs.set('t', Promise.resolve())
  assert.equal(d.cap.restart.check(), false) // 在写交接
  d.handoffs.clear()
  assert.equal(d.cap.restart.check(), true)
  assert.equal(restarts, 1)
  assert.ok(!fs.existsSync(flag))
  fs.writeFileSync(flag, '{}')
  assert.equal(d.cap.restart.check(), false) // 已经在重启
  assert.equal(restarts, 1)
})

test('安装失败切回上一版本并重新安装', async () => {
  const {opts,p,at} = fakeEnv()
  await deploy(opts)
  at[p.app] = OLD
  let installs = 0
  await assert.rejects(deploy({...opts, sh: async (...args) => {
    if (args[0] === '/bin/bash' && ++installs === 1) throw Error('install failed')
    return opts.sh(...args)
  }}), /install failed/)
  assert.equal(at[p.app], OLD)
  assert.equal(installs, 2)
})
