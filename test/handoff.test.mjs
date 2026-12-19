import '../scripts/test-env.mjs' // 必须第一个：HER_OFFLINE=1，不读真实钥匙串（下面再按本文件需要覆盖 HER_HOME / HER_BRAIN）
// her handoff / her hook / her context / her sync-codex / merge-hooks / her attach / distill 扫 Codex。
// 全部在临时 HER_HOME / HER_BRAIN 下跑：config 在 import 时读环境变量，所以先设好再动态 import。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { PassThrough } from 'node:stream'

const tmp = (p = 'her-ho-') => fs.mkdtempSync(path.join(os.tmpdir(), p))
const HOME_DIR = tmp('her-ho-home-')
process.env.HER_HOME = HOME_DIR
process.env.HER_BRAIN = path.join(HOME_DIR, 'brain-unused')
process.env.HER_QUIET = '1'
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const HER = path.join(ROOT, 'bin', 'her')

const { handoffSession, excluded, isShortSession, readSession } = await import('../src/infrastructure/terminal/handoff.mjs')
const { sessionEnd, sessionStart, hookCommand } = await import('../src/infrastructure/terminal/hooks.mjs')
const { buildContext, todoTitles, journalDigest, recentHandoffs, parseContextArgs, LIMITS } = await import('../src/infrastructure/terminal/context.mjs')
const { syncCodex, replaceBlock, markerState, START, END, LEGACY } = await import('../src/infrastructure/terminal/codex-sync.mjs')
const { mergeHooks, mergeFile } = await import('../scripts/merge-hooks.mjs')
const { attachCommand, pendingOutbox, markSent } = await import('../src/tools/work/attach.mjs')
const { attachmentKind, sendAttachment, prepareAttachment, TOKEN_CACHE } = await import('../src/tools/feishu/feishu.mjs')
const { transcriptEntrypoint, sweepHandoffs, sweepCandidates } = await import('../src/infrastructure/terminal/handoff.mjs')
const { RUN_DIR, config } = await import('../src/infrastructure/config.mjs')

const read = (...p) => fs.readFileSync(path.join(...p), 'utf8')
const gitInit = (root) => {
  const git = (...a) => execFileSync('git', ['-C', root, ...a], { encoding: 'utf8' })
  git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't')
  fs.writeFileSync(path.join(root, 'README.md'), '# brain\n')
  git('add', '-A'); git('commit', '-qm', 'init')
  return git
}
const line = (o) => JSON.stringify(o)
// Claude Code 会话 jsonl：每轮 = 用户消息 + 工具调用 + 工具结果 + 最终文字
const claudeRows = (turns, { cwd = '/Users/x/proj', hour = 0 } = {}) => turns.flatMap(([u, a], i) => [
  line({ type: 'user', cwd, timestamp: `2026-12-13T0${hour + i}:00:00Z`, message: { content: u } }),
  line({ type: 'assistant', timestamp: `2026-12-13T0${hour + i}:00:30Z`, message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] } }),
  line({ type: 'user', timestamp: `2026-12-13T0${hour + i}:00:40Z`, message: { content: [{ type: 'tool_result', content: '工具输出' }] } }),
  line({ type: 'assistant', timestamp: `2026-12-13T0${hour + i}:01:00Z`, message: { stop_reason: 'end_turn', content: [{ type: 'text', text: a }] } }),
]).join('\n') + '\n'
const LONG_TURNS = [['帮我查一下 CI 为什么挂了，日志在 Actions 里', '是 lint 失败：未使用的变量'], ['修掉并推上去', '已修复并推送，CI 绿了']]

// ---------------- her handoff ----------------
test('her handoff：写进 journal「## 会话」小节（来源 · 项目 · sid8 · 时间范围）并 commit；重复调用幂等；文件变大只总结新增部分并标"续"', async () => {
  const root = tmp(); const git = gitInit(root)
  const registry = path.join(tmp(), 'handoffs.json')
  const file = path.join(tmp(), 's.jsonl')
  fs.writeFileSync(file, claudeRows(LONG_TURNS))
  const prompts = []
  const askFn = async (p) => { prompts.push(p); return `- 要点 ${prompts.length}` }
  const sid = '11112222-aaaa-bbbb-cccc-ddddeeeeffff'
  const r = await handoffSession({ transcript: file, session: sid }, { env: {}, root, registry, askFn })
  assert.equal(r.status, 'done')
  assert.equal(r.title, '### 终端 · proj · 11112222 · 2026-12-13 08:00–09:01')
  assert.match(prompts[0], /我：帮我查一下 CI 为什么挂了[\s\S]*助手：已修复并推送/)
  assert.ok(!prompts[0].includes('工具输出'))
  assert.match(read(root, 'journal/2026-12-13.md'), /## 会话\n\n### 终端 · proj · 11112222 · 2026-12-13 08:00–09:01\n\n- 要点 1/)
  assert.equal(git('log', '-1', '--format=%s').trim(), 'her handoff 终端 11112222')
  const reg = JSON.parse(read(registry))
  assert.deepEqual([reg[sid].size, reg[sid].parts, reg[sid].source, reg[sid].cwd], [fs.statSync(file).size, 1, 'terminal', '/Users/x/proj'])
  // 文件没变：不调模型、不写
  assert.equal((await handoffSession({ transcript: file, session: sid }, { env: {}, root, registry, askFn })).status, 'unchanged')
  assert.equal(prompts.length, 1)
  // 会话继续（--resume 后又结束）：只总结新增的轮次，标题带（续）
  fs.appendFileSync(file, claudeRows([['再看下部署有没有问题', '部署正常'], ['staging 也检查一遍', 'staging 也正常']], { hour: 3 }))
  const r2 = await handoffSession({ transcript: file, session: sid, source: 'feishu' }, { env: {}, root, registry, askFn })
  assert.equal(r2.title, '### 飞书 · proj · 11112222 · 2026-12-13 11:00–12:01（续）')
  assert.ok(!prompts[1].includes('CI 为什么挂了') && prompts[1].includes('再看下部署'))
  const j = read(root, 'journal/2026-12-13.md')
  assert.equal((j.match(/^### /gm) || []).length, 2)
  assert.equal(JSON.parse(read(registry))[sid].parts, 2)
})

test('her handoff：排除 HER_CHAT=1 / HER_JOB=1 / cwd 在 ~/.her/run 下；短会话（<2 条用户消息且 <300 字）只记录不写、不调模型', async () => {
  const root = tmp(); gitInit(root)
  const registry = path.join(tmp(), 'handoffs.json')
  const askFn = async () => { throw new Error('不该调模型') }
  const file = path.join(tmp(), 's.jsonl')
  fs.writeFileSync(file, claudeRows(LONG_TURNS))
  const o = { root, registry, askFn }
  assert.equal(excluded({ cwd: '/x', env: {} }), null)
  assert.equal((await handoffSession({ transcript: file, session: 's1' }, { ...o, env: { HER_CHAT: '1' } })).status, 'excluded')
  assert.equal((await handoffSession({ transcript: file, session: 's1' }, { ...o, env: { HER_JOB: '1' } })).status, 'excluded')
  assert.equal((await handoffSession({ transcript: file, session: 's1', cwd: path.join(RUN_DIR, 'x') }, { ...o, env: {} })).status, 'excluded')
  const own = path.join(tmp(), 'own.jsonl') // 没传 --cwd 时用会话记录里的 cwd 判断
  fs.writeFileSync(own, claudeRows(LONG_TURNS, { cwd: RUN_DIR }))
  assert.equal((await handoffSession({ transcript: own, session: 's2' }, { ...o, env: {} })).status, 'excluded')
  assert.deepEqual(fs.existsSync(registry) ? JSON.parse(read(registry)) : {}, {}) // 认领过又撤销：不留记录
  const short = path.join(tmp(), 'short.jsonl')
  fs.writeFileSync(short, claudeRows([['你好', '你好！']]))
  const s = await readSession(short)
  assert.deepEqual([s.userCount, isShortSession(s)], [1, true])
  assert.equal(isShortSession({ userCount: 1, chars: 300 }), false)
  assert.equal(isShortSession({ userCount: 2, chars: 10 }), false)
  assert.equal((await handoffSession({ transcript: short, session: 's3' }, { ...o, env: {} })).status, 'short')
  assert.equal(JSON.parse(read(registry)).s3.end, undefined) // end 不前移
  assert.ok(!fs.existsSync(path.join(root, 'journal')))
})

test('增量交接扫 Codex 会话（48 小时内按日期分的目录），按同样方式写回（来源 Codex，session 取文件名里的 uuid）', async () => {
  const root = tmp(); gitInit(root)
  const codexRoot = tmp()
  const dir = path.join(codexRoot, '2026', '12', '13')
  fs.mkdirSync(dir, { recursive: true })
  const uuid = '0199aaaa-bbbb-7ccc-8ddd-eeeeffff0000'
  const ts = (h) => `2026-12-13T0${h}:00:00Z`
  const msg = (role, type, text, h) => line({ timestamp: ts(h), type: 'response_item', payload: { type: 'message', role, content: [{ type, text }] } })
  const f1 = path.join(dir, `rollout-2026-12-13T08-00-00-${uuid}.jsonl`)
  fs.writeFileSync(f1, [
    line({ timestamp: ts(1), type: 'session_meta', payload: { cwd: '/Users/x/sample' } }),
    msg('user', 'input_text', '帮我把回测脚本的手续费改成万二', 1), msg('assistant', 'output_text', '已改为万二并重跑回测', 2),
    msg('user', 'input_text', '再出一张收益曲线图', 3), msg('assistant', 'output_text', '图已生成在 out/curve.png', 4),
  ].join('\n') + '\n')
  const f2 = path.join(dir, 'rollout-short-x.jsonl')
  fs.writeFileSync(f2, msg('user', 'input_text', '嗨', 1) + '\n')
  const idle = new Date('2026-12-13T13:00:00+08:00')
  for (const f of [f1, f2]) fs.utimesSync(f, idle, idle)
  const now = Date.parse('2026-12-14T09:00:00+08:00') // 第二天：前一天目录也在 48 小时窗口里
  const registry = path.join(tmp(), 'handoffs.json')
  const askFn = async () => '- 手续费改万二，回测重跑'
  const o = { now, codexRoot, projectsRoot: tmp(), root, registry, askFn }
  assert.deepEqual(await sweepHandoffs({ ...o, dryRun: true }), { candidates: 2, done: 0, skipped: 0, failed: 0, deferred: 0 })
  assert.deepEqual(await sweepHandoffs(o), { candidates: 2, done: 1, skipped: 1, failed: 0, deferred: 0 })
  assert.match(read(root, 'journal/2026-12-13.md'), /## 会话\n\n### Codex · sample · 0199aaaa · 2026-12-13 09:00–12:00\n\n- 手续费改万二/)
  assert.deepEqual(await sweepHandoffs({ ...o, askFn: async () => { throw new Error('x') } }), { candidates: 0, done: 0, skipped: 0, failed: 0, deferred: 0 }) // 幂等：登记过、没变的不再是候选
  assert.equal((await sweepHandoffs({ ...o, now: Date.parse('2026-12-16T09:00:00+08:00'), registry: path.join(tmp(), 'h2.json'), dryRun: true })).candidates, 0) // 最后活动超过 48 小时：放弃
})

// ---------------- her hook ----------------
test('hook session-end：派生后台 her handoff 后立刻返回（可注入 spawn）；排除和缺字段直接跳过', () => {
  const spawned = []
  const spawnFn = (args) => { spawned.push(args); return 4242 }
  const raw = JSON.stringify({ session_id: 'sid-1', transcript_path: '/t/s.jsonl', cwd: '/Users/x/proj', hook_event_name: 'SessionEnd', reason: 'exit' })
  const t0 = performance.now()
  const r = sessionEnd(raw, { env: {}, spawnFn })
  assert.ok(performance.now() - t0 < 50)
  assert.deepEqual(r, { action: 'spawned', pid: 4242, args: ['handoff', '--transcript', '/t/s.jsonl', '--session', 'sid-1', '--source', 'terminal', '--cwd', '/Users/x/proj'] })
  assert.equal(sessionEnd(raw, { env: { HER_CHAT: '1' }, spawnFn }).action, 'skip')
  assert.equal(sessionEnd(raw, { env: { HER_JOB: '1' }, spawnFn }).action, 'skip')
  assert.equal(sessionEnd(JSON.stringify({ session_id: 'x', transcript_path: '/t', cwd: RUN_DIR }), { env: {}, spawnFn }).action, 'skip')
  assert.equal(sessionEnd('not json', { env: {}, spawnFn }).action, 'skip')
  assert.equal(spawned.length, 1)
})

test('hook session-start：输出 hookSpecificOutput.additionalContext（≤1500 字）；排除时、情境为空或出错时输出为空', async () => {
  const s = sessionStart(JSON.stringify({ cwd: '/x', source: 'startup' }), { env: {}, contextFn: () => 'x'.repeat(3000) })
  const j = JSON.parse(s)
  assert.equal(j.hookSpecificOutput.hookEventName, 'SessionStart')
  assert.equal(j.hookSpecificOutput.additionalContext.length, LIMITS.terminal)
  assert.equal(sessionStart('{}', { env: { HER_CHAT: '1' }, contextFn: () => 'x' }), '')
  assert.equal(sessionStart('{}', { env: {}, contextFn: () => '' }), '')
  assert.equal(sessionStart('{}', { env: {}, contextFn: () => { throw new Error('boom') } }), '')
  // hookCommand：stdin 不关闭也不会卡住；未知事件返回 0
  const input = new PassThrough()
  let out = ''
  const t0 = Date.now()
  assert.equal(await hookCommand(['session-start'], { input, out: { write: (x) => { out += x } }, env: { HER_JOB: '1' } }), 0)
  assert.ok(Date.now() - t0 < 1500)
  assert.equal(out, '')
  assert.equal(await hookCommand(['bogus'], { input: Object.assign(new PassThrough(), { isTTY: true }) }), 0)
})

const runHer = (args, { input = '', env = {} } = {}) => new Promise((resolve) => {
  const t0 = Date.now()
  const base = { ...process.env }
  for (const k of Object.keys(base)) if (/^(HER_|CLAUDE)/.test(k)) delete base[k]
  const child = spawn(process.execPath, [HER, ...args], { env: { ...base, ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
  let stdout = '', stderr = ''
  child.stdout.on('data', (d) => { stdout += d })
  child.stderr.on('data', (d) => { stderr += d })
  child.on('exit', (code) => resolve({ code, stdout, stderr, ms: Date.now() - t0 }))
  child.stdin.end(input)
})

function fixtureBrain() {
  const brain = tmp('her-ho-brain-')
  fs.mkdirSync(path.join(brain, 'journal'), { recursive: true })
  fs.writeFileSync(path.join(brain, 'todo.md'), '# Todo\n\n## P0 · 今天\n- [ ] **回复小何的方案** — 周五前 <!-- id:t-1 -->\n- [x] 已完成的\n\n## P1\n- [ ] 升级 Mac mini 的 Node — 顺便清理磁盘\n')
  return brain
}

test('bin/her hook session-start（真实进程）：1 秒内输出合法 JSON，内容来自临时 brain', async () => {
  const home = tmp(); const brain = fixtureBrain()
  const r = await runHer(['hook', 'session-start'], { input: JSON.stringify({ session_id: 's', cwd: '/Users/x', source: 'startup' }), env: { HER_HOME: home, HER_BRAIN: brain } })
  assert.equal(r.code, 0, r.stderr)
  assert.ok(r.ms < 1000, `${r.ms}ms`)
  const ctx = JSON.parse(r.stdout).hookSpecificOutput.additionalContext
  assert.match(ctx, /^## 当前情境（\d{4}-\d{2}-\d{2} \d{2}:\d{2} 星期./)
  assert.match(ctx, /- \[P0\] 回复小何的方案\n- \[P1\] 升级 Mac mini 的 Node/)
  assert.ok(ctx.length <= 1500)
  const ex = await runHer(['hook', 'session-start'], { input: '{}', env: { HER_HOME: home, HER_BRAIN: brain, HER_CHAT: '1' } })
  assert.deepEqual([ex.code, ex.stdout], [0, ''])
})

test('bin/her hook session-end（真实进程）：立刻返回 0，后台 her handoff 把短会话记进临时 HER_HOME 的 handoffs.json', async () => {
  const home = tmp(); const brain = tmp()
  const file = path.join(tmp(), 'sess.jsonl')
  fs.writeFileSync(file, claudeRows([['试一下', '好的']]))
  const r = await runHer(['hook', 'session-end'], { input: JSON.stringify({ session_id: 'bg-sess-1', transcript_path: file, cwd: '/Users/x/proj', reason: 'exit' }), env: { HER_HOME: home, HER_BRAIN: brain } })
  assert.equal(r.code, 0, r.stderr)
  assert.ok(r.ms < 1500, `${r.ms}ms`)
  assert.equal(r.stdout, '')
  const reg = path.join(home, 'handoffs.json')
  const done = () => { try { return JSON.parse(read(reg))['bg-sess-1']?.size != null } catch { return false } } // 先写的是 claim 占位，等到最终记录
  for (let i = 0; i < 100 && !done(); i++) await new Promise((res) => setTimeout(res, 50))
  const entry = JSON.parse(read(reg))['bg-sess-1']
  assert.deepEqual([entry.size, entry.source, entry.cwd, entry.end], [fs.statSync(file).size, 'terminal', '/Users/x/proj', undefined])
  assert.ok(fs.readdirSync(path.join(home, 'logs')).some((f) => f.startsWith('hook-')))
})

// ---------------- her context ----------------
test('her context：时间星期、待办标题、今日推送摘要、最近 3 个交接一句话；超长先砍待办再按行截断', () => {
  const brain = fixtureBrain()
  const now = new Date('2026-12-13T15:20:00+08:00') // 周日
  fs.writeFileSync(path.join(brain, 'journal', '2026-12-13.md'), '# 2026-12-13\n\n## Todo\n\n- [ ] a\n- [x] b\n\n## 代码库变化\n\n12 个 PR 合入，3 个仓库\n\n## 会话\n\n### 终端 · proj · aaaa1111 · 2026-12-13 09:00–10:00\n\n- 修 CI\n- 推上去了\n\n### 终端 · sample · bbbb2222 · 2026-12-13 14:00–14:30\n\n- 回测\n\n## 私聊会话\n\n### cccc3333 · 2026-12-13 11:00–11:20 · 查 VPN\n\n- 换端口\n')
  fs.writeFileSync(path.join(brain, 'journal', '2026-12-12.md'), '## 会话\n\n### 终端 · old · dddd4444 · 2026-12-12 20:00–21:00\n\n- 老的\n')
  const ctx = buildContext({ kind: 'terminal', root: brain, now })
  assert.match(ctx, /^## 当前情境（2026-12-13 15:20 星期日，Asia\/Shanghai）/)
  assert.match(ctx, /- 代码库日报已推送：12 个 PR 合入，3 个仓库\n- 今日 Todo 已推送（2 项）\n- 日报草稿：未生成/)
  assert.match(ctx, /- 终端 · proj · aaaa1111 · 2026-12-13 09:00–10:00：修 CI（2026-12-13）\n- cccc3333 · 2026-12-13 11:00–11:20 · 查 VPN：换端口（2026-12-13）\n- 终端 · sample · bbbb2222 · 2026-12-13 14:00–14:30：回测（2026-12-13）$/)
  assert.ok(!ctx.includes('dddd4444')) // 只要最近 3 个
  assert.deepEqual(recentHandoffs({ root: brain, now, n: 5 }).map((r) => r.date), ['2026-12-12', '2026-12-13', '2026-12-13', '2026-12-13'])
  assert.deepEqual(todoTitles('## P2 · 有空\n- [ ] 普通 — 细节 <!-- id:t-3 -->\n- [x] 完成'), ['- [P2] 普通'])
  assert.deepEqual(journalDigest('## 日报草稿\n\nx'), ['- 日报草稿：已生成（journal「## 日报草稿」）'])
  // 截断：200 条待办
  fs.writeFileSync(path.join(brain, 'todo.md'), '## P1\n' + Array.from({ length: 200 }, (_, i) => `- [ ] 待办事项第 ${i} 条，写得稍微长一点`).join('\n'))
  const t = buildContext({ kind: 'terminal', root: brain, now })
  assert.ok(t.length <= 1500, String(t.length))
  assert.match(t, /- …还有 \d+ 项（brain\/todo\.md）/)
  assert.match(t, /### 最近的会话/) // 砍的是待办，其他段保留
  const c = buildContext({ kind: 'chat', root: brain, now })
  assert.ok(c.length <= 6000 && c.length > t.length)
  assert.ok(buildContext({ kind: 'terminal', max: 300, root: brain, now }).length <= 300)
  assert.deepEqual(parseContextArgs(['--for', 'chat', '--max=800']), { kind: 'chat', max: 800 })
  assert.throws(() => parseContextArgs(['--for', 'x']), /--for/)
})

// ---------------- her sync-codex ----------------
test('her sync-codex：标记之间替换、标记外原样保留；第一次写入前备份；内容不变不写；自动触发只更新已有标记块', () => {
  const brain = tmp()
  fs.mkdirSync(path.join(brain, 'preferences'))
  fs.writeFileSync(path.join(brain, 'CORE.md'), '# CORE\n我是 用户\n')
  fs.writeFileSync(path.join(brain, 'preferences', 'general.md'), '# general\n- 直接改文件\n')
  const dir = tmp()
  const file = path.join(dir, 'AGENTS.md')
  fs.writeFileSync(file, '# 我自己的 Codex 规则\n\n- 用中文\n')
  assert.equal(syncCodex({ file, root: brain, onlyIfMarked: true }), 'unmarked')
  assert.equal(read(file), '# 我自己的 Codex 规则\n\n- 用中文\n')
  assert.equal(syncCodex({ file, root: brain, now: new Date('2026-12-13T10:00:00+08:00') }), 'written')
  const md = read(file)
  assert.ok(md.startsWith('# 我自己的 Codex 规则\n\n- 用中文\n\n<!-- her:brain:start -->'))
  assert.match(md, /我是 用户[\s\S]*- 直接改文件[\s\S]*<!-- her:brain:end -->\n$/)
  assert.deepEqual(fs.readdirSync(dir).sort(), ['AGENTS.md', 'AGENTS.md.bak-20261213100000'])
  // 用户在标记后面加了内容；brain 改了 → 只换块
  fs.appendFileSync(file, '\n## 后加的\n')
  fs.writeFileSync(path.join(brain, 'CORE.md'), '# CORE\n我是 eve\n')
  assert.equal(syncCodex({ file, root: brain, onlyIfMarked: true }), 'written')
  const md2 = read(file)
  assert.ok(md2.includes('我是 eve') && !md2.includes('我是 用户') && md2.endsWith('\n## 后加的\n') && md2.startsWith('# 我自己的 Codex 规则'))
  assert.equal((md2.match(/her:brain:start/g) || []).length, 1)
  assert.equal(syncCodex({ file, root: brain }), 'unchanged')
  assert.equal(fs.readdirSync(dir).length, 2) // 有标记后不再备份
  assert.equal(replaceBlock('', `${START}\nx\n${END}`), `${START}\nx\n${END}\n`)
  const fresh = path.join(dir, 'new', 'AGENTS.md')
  assert.equal(syncCodex({ file: fresh, root: brain }), 'written') // 文件不存在：直接创建
  assert.equal(syncCodex({ file, root: tmp() }), 'no-brain')
})

test('her sync-codex：改名前的 pa:brain 标记一次性迁移成新标记（只留一个块）；新旧标记并存判 broken', () => {
  const brain = tmp()
  fs.writeFileSync(path.join(brain, 'CORE.md'), '# CORE\n我是 用户\n')
  const file = path.join(tmp(), 'AGENTS.md')
  fs.writeFileSync(file, `# 规则\n\n${LEGACY[0]}\n旧的\n${LEGACY[1]}\n\n## 后面的\n`)
  assert.equal(markerState(read(file)), 'ok')
  assert.equal(syncCodex({ file, root: brain, onlyIfMarked: true }), 'written')
  const md = read(file)
  assert.ok(md.startsWith(`# 规则\n\n${START}`) && md.endsWith(`${END}\n\n## 后面的\n`) && md.includes('我是 用户'))
  assert.ok(!md.includes('pa:brain') && !md.includes('旧的'))
  assert.equal(md.split(START).length, 2)
  assert.equal(syncCodex({ file, root: brain }), 'unchanged')
  assert.equal(markerState(`${START}\nx\n${END}\n${LEGACY[0]}\ny\n${LEGACY[1]}`), 'broken')
  assert.equal(markerState(`${LEGACY[0]}\nx\n${LEGACY[1]}\n${LEGACY[0]}\n${LEGACY[1]}`), 'broken')
})

// ---------------- install.sh 合并 hooks ----------------
test('merge-hooks：幂等合并 SessionStart / SessionEnd，保留已有 hooks 和其他字段；有改动才备份；JSON 无效时报错不覆盖', () => {
  const her = '/Users/x/.local/bin/her'
  const existing = { model: 'opus', hooks: { SessionStart: [{ matcher: 'startup', hooks: [{ type: 'command', command: 'echo hi' }] }], Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] } }
  const { settings, added } = mergeHooks(existing, her)
  assert.deepEqual(added, ['SessionStart', 'SessionEnd'])
  assert.equal(settings.model, 'opus')
  assert.deepEqual(settings.hooks.Stop, existing.hooks.Stop)
  assert.deepEqual(settings.hooks.SessionStart, [existing.hooks.SessionStart[0], { hooks: [{ type: 'command', command: `${her} hook session-start`, timeout: 5 }] }])
  assert.deepEqual(settings.hooks.SessionEnd, [{ hooks: [{ type: 'command', command: `${her} hook session-end`, timeout: 10 }] }])
  assert.equal(existing.hooks.SessionEnd, undefined) // 纯函数
  assert.deepEqual(mergeHooks(settings, her).added, [])
  const dir = tmp()
  const file = path.join(dir, 'settings.json')
  fs.writeFileSync(file, JSON.stringify(existing))
  const r = mergeFile(file, her, { now: new Date('2026-12-13T02:00:00Z') })
  assert.equal(r.backup, `${file}.bak-20261213-100000`) // 本地时间（+08:00）
  assert.deepEqual(JSON.parse(read(r.backup)), existing)
  assert.deepEqual(JSON.parse(read(file)), settings)
  assert.deepEqual(mergeFile(file, her), { added: [], replaced: [], backup: null })
  assert.equal(fs.readdirSync(dir).length, 2)
  fs.writeFileSync(file, '{ broken')
  assert.throws(() => mergeFile(file, her), /不是合法的 JSON.*未改动/)
  assert.equal(read(file), '{ broken')
  // 命令行：一行中文报错、退出码 1、不打 Node 堆栈
  const cli = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'merge-hooks.mjs'), file, her], { encoding: 'utf8' })
  assert.equal(cli.status, 1)
  assert.match(cli.stderr, /^! hooks 未合并：.*不是合法的 JSON/)
  assert.ok(!/at mergeFile|SyntaxError: Expected/.test(cli.stderr.split('\n').slice(1).join('\n')))
  const none = path.join(dir, 'none.json')
  assert.deepEqual(mergeFile(none, her).backup, null)
  assert.equal(Object.keys(JSON.parse(read(none)).hooks).length, 2)
})

test('merge-hooks：改名前的 …/pa hook 条目原地换成 her 的（保留分组和 timeout），不追加重复；her 已存在时删掉旧条目和空分组；有改动才备份', () => {
  const her = '/Users/x/.local/bin/her'
  const old = {
    hooks: {
      SessionStart: [{ hooks: [{ type: 'command', command: 'echo hi' }, { type: 'command', command: '/Users/x/.local/bin/pa hook session-start', timeout: 7 }] }],
      SessionEnd: [{ hooks: [{ type: 'command', command: '/Users/x/.local/bin/pa hook session-end', timeout: 10 }] }, { hooks: [{ type: 'command', command: `${her} hook session-end`, timeout: 10 }] }],
      Stop: [{ hooks: [{ type: 'command', command: '/Users/x/.local/bin/pa hook session-end' }] }], // 别的事件不动
    },
  }
  const { settings, added, replaced } = mergeHooks(old, her)
  assert.deepEqual(added, [])
  assert.deepEqual(replaced, ['SessionStart', 'SessionEnd'])
  assert.deepEqual(settings.hooks.SessionStart, [{ hooks: [{ type: 'command', command: 'echo hi' }, { type: 'command', command: `${her} hook session-start`, timeout: 7 }] }])
  assert.deepEqual(settings.hooks.SessionEnd, [{ hooks: [{ type: 'command', command: `${her} hook session-end`, timeout: 10 }] }])
  assert.deepEqual(settings.hooks.Stop, old.hooks.Stop)
  assert.deepEqual(mergeHooks(settings, her), { settings, added: [], replaced: [] })
  assert.equal(mergeHooks({ hooks: { SessionEnd: [{ hooks: [{ type: 'command', command: 'mypa hook session-end' }] }] } }, her).replaced.length, 0) // 只认 …/pa 或裸 pa
  const file = path.join(tmp(), 'settings.json')
  fs.writeFileSync(file, JSON.stringify(old))
  const r = mergeFile(file, her, { now: new Date('2026-12-13T02:00:00Z') })
  assert.deepEqual([r.added, r.replaced, r.backup], [[], ['SessionStart', 'SessionEnd'], `${file}.bak-20261213-100000`])
  assert.deepEqual(JSON.parse(read(file)), settings)
  assert.deepEqual(mergeFile(file, her), { added: [], replaced: [], backup: null })
})

// ---------------- her attach ----------------
test('her attach：缺 HER_CHAT_REPLY_TO 报错退出；发图片 / 文件并记入 outbox 的已发送清单；空文件和超 30MB 拒绝', async () => {
  const dir = tmp()
  const outbox = path.join(dir, 'outbox'); fs.mkdirSync(outbox)
  const png = path.join(outbox, 'shot.png'); fs.writeFileSync(png, 'png-bytes')
  const md = path.join(dir, 'report.md'); fs.writeFileSync(md, '# r')
  const errs = [], outs = [], sent = []
  const io = { out: (s) => outs.push(s), err: (s) => errs.push(s), sendFn: async (id, file, o) => { sent.push([id, file, o.name]) } }
  assert.equal(await attachCommand([png], { ...io, env: {} }), 1)
  assert.match(errs[0], /HER_CHAT_REPLY_TO/)
  assert.equal(sent.length, 0)
  const env = { HER_CHAT_REPLY_TO: 'om_1', HER_CHAT_OUTBOX: outbox }
  assert.deepEqual(pendingOutbox(outbox), [png])
  assert.equal(await attachCommand([png], { ...io, env }), 0)
  assert.equal(await attachCommand([md, '--name', '周报.md'], { ...io, env }), 0)
  assert.deepEqual(sent, [['om_1', png, 'shot.png'], ['om_1', md, '周报.md']])
  assert.deepEqual(pendingOutbox(outbox), []) // her attach 发过的，运行结束后不会再发
  const empty = path.join(dir, 'empty.txt'); fs.writeFileSync(empty, '')
  assert.equal(await attachCommand([empty], { ...io, env }), 1)
  const big = path.join(dir, 'big.bin'); fs.writeFileSync(big, ''); fs.truncateSync(big, 30 * 1024 * 1024 + 1)
  assert.equal(await attachCommand([big], { ...io, env }), 1)
  assert.match(errs.at(-1), /超过飞书附件上限 30MB/)
  assert.equal(await attachCommand([path.join(dir, 'nope')], { ...io, env }), 1)
  assert.equal(await attachCommand([], { ...io, env }), 2)
  assert.equal(sent.length, 2)
  // --no-send 调试：只打印
  outs.length = 0
  assert.equal(await attachCommand([md], { ...io, env: { ...env, HER_CHAT_NO_SEND: '1' } }), 0)
  assert.deepEqual(JSON.parse(outs[0]), { action: 'attach', message_id: 'om_1', file: md, name: 'report.md' })
  markSent(outbox, path.join(outbox, 'x')) // 不存在的文件也不报错
})

test('sendAttachment：图片走 im/v1/images，其他走 im/v1/files（pdf/doc/xls/ppt 或 stream），都在话题里回复（mock fetch）', async () => {
  assert.deepEqual(attachmentKind('a.PNG', 100), { kind: 'image' })
  assert.deepEqual(attachmentKind('a.png', 11 * 1024 * 1024), { kind: 'file', fileType: 'stream' }) // 超 10MB 的图片按文件发
  assert.deepEqual(attachmentKind('a.docx', 1), { kind: 'file', fileType: 'doc' })
  assert.deepEqual(attachmentKind('a.mp4', 1), { kind: 'file', fileType: 'stream' })
  fs.mkdirSync(path.dirname(TOKEN_CACHE), { recursive: true })
  fs.writeFileSync(TOKEN_CACHE, JSON.stringify({ appId: config.feishu.appId, token: 'test-token', expiresAt: Date.now() + 3600000 }))
  const calls = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const u = new URL(url)
    const form = init.body instanceof FormData ? Object.fromEntries([...init.body.entries()].map(([k, v]) => [k, typeof v === 'string' ? v : `<blob ${v.name}>`])) : null
    calls.push({ path: u.pathname, query: u.search, form, body: form ? null : JSON.parse(init.body) })
    const data = u.pathname.endsWith('/images') ? { image_key: 'img_k' } : u.pathname.endsWith('/files') ? { file_key: 'file_k' } : { message_id: 'om_new', root_id: 'om_1', thread_id: 'omt_1' }
    return new Response(JSON.stringify({ code: 0, data }), { status: 200 })
  }
  try {
    const dir = tmp()
    const png = path.join(dir, 'a.png'); fs.writeFileSync(png, 'png')
    const pdf = path.join(dir, 'b.pdf'); fs.writeFileSync(pdf, 'pdf')
    const r = await sendAttachment('om_1', png)
    assert.equal(r.message_id, 'om_new')
    await sendAttachment('om_1', pdf, { name: '报告.pdf' })
    assert.deepEqual(calls.map((c) => c.path), ['/open-apis/im/v1/images', '/open-apis/im/v1/messages/om_1/reply', '/open-apis/im/v1/files', '/open-apis/im/v1/messages/om_1/reply'])
    assert.deepEqual(calls[0].form, { image_type: 'message', image: '<blob a.png>' })
    assert.deepEqual([calls[1].body.msg_type, JSON.parse(calls[1].body.content), calls[1].body.reply_in_thread], ['image', { image_key: 'img_k' }, true])
    assert.deepEqual(calls[2].form, { file_type: 'pdf', file_name: '报告.pdf', file: '<blob 报告.pdf>' })
    assert.deepEqual(JSON.parse(calls[3].body.content), { file_key: 'file_k' })
    assert.ok(calls[1].body.uuid && calls[1].body.uuid !== calls[3].body.uuid)
  } finally { globalThis.fetch = realFetch }
})

// ---------------- 审查修复的回归 ----------------
const withEntry = (rows, ep) => rows.split('\n').map((l) => (l ? JSON.stringify({ ...JSON.parse(l), entrypoint: ep }) : l)).join('\n')

test('非交互会话不写：hook 环境 CLAUDE_CODE_ENTRYPOINT / 会话记录里的 entrypoint 不在白名单（sdk-cli、sdk-ts）；临时目录 cwd 不写', async () => {
  const spawned = []
  const spawnFn = (args) => { spawned.push(args); return 1 }
  const raw = JSON.stringify({ session_id: 'sid-1', transcript_path: '/t/s.jsonl', cwd: '/Users/x/proj' })
  assert.equal(sessionEnd(raw, { env: { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }, spawnFn }).action, 'skip')
  assert.equal(sessionEnd(raw, { env: { CLAUDE_CODE_ENTRYPOINT: 'sdk-ts' }, spawnFn }).action, 'skip')
  assert.equal(sessionEnd(JSON.stringify({ session_id: 's', transcript_path: '/t', cwd: '/private/var/folders/ab/T/x' }), { env: {}, spawnFn }).action, 'skip')
  assert.equal(sessionEnd(JSON.stringify({ session_id: 's', transcript_path: '/t', cwd: '/tmp/uitest' }), { env: {}, spawnFn }).action, 'skip')
  assert.equal(sessionEnd(raw, { env: { CLAUDE_CODE_ENTRYPOINT: 'cli' }, spawnFn }).action, 'spawned')
  assert.equal(sessionStart(raw, { env: { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }, contextFn: () => 'x' }), '')
  assert.equal(spawned.length, 1)
  assert.equal(excluded({ cwd: '/Users/x', env: {}, entrypoint: 'sdk-cli', cfg: { entrypoints: ['cli', 'sdk-cli'] } }), null) // 白名单可配置
  // 会话记录里的 entrypoint（后台 handoff / distill 补做时没有 hook 环境）
  const root = tmp(); gitInit(root)
  const registry = path.join(tmp(), 'handoffs.json')
  const sdk = path.join(tmp(), 'sdk.jsonl')
  fs.writeFileSync(sdk, withEntry(claudeRows(LONG_TURNS), 'sdk-cli'))
  assert.equal(transcriptEntrypoint(sdk), 'sdk-cli')
  const askFn = async () => { throw new Error('不该调模型') }
  const r = await handoffSession({ transcript: sdk, session: 'sdk1' }, { env: {}, root, registry, askFn })
  assert.deepEqual([r.status, r.reason], ['excluded', '非交互会话（entrypoint sdk-cli）'])
})

test('her handoff 并发：登记表的锁不跨模型调用，不同会话并行写；同一会话正在处理 → busy；失败撤销认领，下次能重来', async () => {
  const root = tmp(); gitInit(root)
  const registry = path.join(tmp(), 'handoffs.json')
  const files = [1, 2, 3].map((i) => { const f = path.join(tmp(), `c${i}.jsonl`); fs.writeFileSync(f, claudeRows(LONG_TURNS, { hour: i })); return f })
  let inflight = 0, peak = 0
  const askFn = async () => { inflight++; peak = Math.max(peak, inflight); await new Promise((r) => setTimeout(r, 150)); inflight--; return '- 要点' }
  const rs = await Promise.all(files.map((f, i) => handoffSession({ transcript: f, session: `cc${i}` }, { env: {}, root, registry, askFn })))
  assert.deepEqual(rs.map((r) => r.status), ['done', 'done', 'done'])
  assert.equal(peak, 3) // 模型调用是并行的
  const reg = JSON.parse(read(registry))
  assert.ok(['cc0', 'cc1', 'cc2'].every((k) => reg[k].parts === 1 && !reg[k].claim))
  // 同一会话同时两次：一个 busy
  fs.appendFileSync(files[0], claudeRows([['继续部署 staging 环境并检查', '部署完成，检查通过'], ['再看一下生产', '生产正常']], { hour: 6 }))
  const both = await Promise.all([0, 1].map(() => handoffSession({ transcript: files[0], session: 'cc0' }, { env: {}, root, registry, askFn })))
  assert.deepEqual(both.map((r) => r.status).sort(), ['busy', 'done'])
  // 失败：撤销认领、原记录不变，下次重来
  const f4 = path.join(tmp(), 'c4.jsonl'); fs.writeFileSync(f4, claudeRows(LONG_TURNS))
  await assert.rejects(handoffSession({ transcript: f4, session: 'cc4' }, { env: {}, root, registry, askFn: async () => { throw new Error('模型挂了') } }), /模型挂了/)
  assert.equal(JSON.parse(read(registry)).cc4, undefined)
  assert.equal((await handoffSession({ transcript: f4, session: 'cc4' }, { env: {}, root, registry, askFn })).status, 'done')
})

test('增量交接扫终端会话：闲置 ≥20 分钟、48 小时内动过的顶层 <sid>.jsonl；登记过没变的跳过；非交互的排除并登记；最多 sweepMax 个；变大了写"续"；失败按退避', async () => {
  const root = tmp(); gitInit(root)
  const registry = path.join(tmp(), 'handoffs.json')
  const projects = tmp()
  const pdir = path.join(projects, '-Users-x-proj'); fs.mkdirSync(path.join(pdir, 'aaaa', 'subagents'), { recursive: true })
  const now = Date.parse('2026-12-13T14:00:00+08:00')
  const at = (min) => new Date(now - min * 60000)
  const mk = (name, rows, mtime) => { const f = path.join(pdir, name); fs.writeFileSync(f, rows); fs.utimesSync(f, mtime, mtime); return f }
  const aaaa = mk('aaaa.jsonl', withEntry(claudeRows(LONG_TURNS), 'cli'), at(90))
  mk('bbbb.jsonl', withEntry(claudeRows(LONG_TURNS), 'sdk-cli'), at(80)) // her chat / 其他工具起的
  mk('cccc.jsonl', claudeRows(LONG_TURNS), new Date('2026-12-01T12:00:00+08:00')) // 超过 48 小时
  mk('dddd.jsonl', claudeRows(LONG_TURNS), at(70))
  mk('eeee.jsonl', claudeRows(LONG_TURNS), at(60))
  mk('ffff.jsonl', claudeRows(LONG_TURNS), at(5)) // 还在用（没闲置 20 分钟）
  fs.writeFileSync(path.join(pdir, 'aaaa', 'subagents', 'agent-1.jsonl'), claudeRows(LONG_TURNS))
  fs.writeFileSync(registry, JSON.stringify({ dddd: { size: fs.statSync(path.join(pdir, 'dddd.jsonl')).size, parts: 1 } }))
  const asked = []
  const askFn = async (p) => { asked.push(p); return '- 补的' }
  const o = { now, projectsRoot: projects, codexRoot: tmp(), root, registry, askFn }
  assert.deepEqual(sweepCandidates({ now, projectsRoot: projects, codexRoot: tmp(), reg: JSON.parse(read(registry)) }).map((c) => c.session), ['aaaa', 'bbbb', 'eeee'])
  assert.deepEqual(await sweepHandoffs({ ...o, cfg: { ...config.handoff, sweepMax: 1 } }), { candidates: 3, done: 1, skipped: 0, failed: 0, deferred: 2 }) // 写了 aaaa，剩下的下次
  assert.deepEqual(await sweepHandoffs(o), { candidates: 2, done: 1, skipped: 1, failed: 0, deferred: 0 }) // bbbb 排除（登记大小），eeee 写了
  assert.equal(JSON.parse(read(registry)).bbbb.excluded, '非交互会话（entrypoint sdk-cli）')
  assert.equal((await sweepHandoffs(o)).candidates, 0)
  assert.equal(asked.length, 2)
  assert.match(read(root, 'journal/2026-12-13.md'), /### 终端 · proj · aaaa ·[\s\S]*### 终端 · proj · eeee ·/)
  // aaaa 后来又用了一阵：闲置够了只总结新增部分，标"续"
  fs.appendFileSync(aaaa, claudeRows([['继续部署 staging 环境并检查一下监控', '部署完成，监控正常'], ['再看一下生产环境的日志', '生产正常，没有报错']], { hour: 4 }))
  fs.utimesSync(aaaa, at(30), at(30))
  assert.equal((await sweepHandoffs(o)).done, 1)
  assert.match(read(root, 'journal/2026-12-13.md'), /### 终端 · proj · aaaa · 2026-12-13 12:00–13:01（续）/)
  assert.match(asked.at(-1), /继续部署 staging/)
  assert.doesNotMatch(asked.at(-1), /CI 为什么挂了/)
  // 失败：登记 fail，退避期内不再是候选；退避过了再试
  const gggg = mk('gggg.jsonl', claudeRows(LONG_TURNS), at(40))
  assert.deepEqual(await sweepHandoffs({ ...o, askFn: async () => { throw new Error('模型挂了') } }), { candidates: 1, done: 0, skipped: 0, failed: 1, deferred: 0 })
  assert.equal(JSON.parse(read(registry)).gggg.fail.count, 1)
  assert.equal((await sweepHandoffs({ ...o, now: now + 10 * 60000 })).candidates, 0)
  assert.equal((await sweepHandoffs({ ...o, now: now + 30 * 60000 })).done, 2) // gggg 退避过了；ffff 也闲置够了
  assert.equal(JSON.parse(read(registry)).gggg.fail, undefined) // 成功后清掉
  assert.equal(JSON.parse(read(registry)).gggg.size, fs.statSync(gggg).size)
})

test('附件脱敏：文件名一律 redact；文本内容脱敏后发，二进制原样；sendAttachment 用给定的 buf、不再按路径读', async () => {
  const key = 'sk-ant-api03-AbCdEf1234567890XyZaBcDeF'
  const t = prepareAttachment(Buffer.from(`# 报告\napi_key = ${key}\n`), `notes-${key}.md`)
  assert.equal(t.redacted, true)
  assert.ok(!t.buf.toString().includes(key) && t.buf.toString().includes('[密钥已隐去]'))
  assert.ok(!t.name.includes(key))
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, key.length])
  assert.equal(prepareAttachment(png, 'a.png').buf, png)
  const clean = Buffer.from('普通文本')
  assert.equal(prepareAttachment(clean, 'a.txt').buf, clean)
  fs.mkdirSync(path.dirname(TOKEN_CACHE), { recursive: true })
  fs.writeFileSync(TOKEN_CACHE, JSON.stringify({ appId: config.feishu.appId, token: 'test-token', expiresAt: Date.now() + 3600000 }))
  const uploads = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    if (init.body instanceof FormData) { const f = init.body.get('file'); uploads.push({ name: init.body.get('file_name'), text: await f.text() }) }
    return new Response(JSON.stringify({ code: 0, data: { file_key: 'k', message_id: 'om_n' } }), { status: 200 })
  }
  try {
    await sendAttachment('om_1', '/does/not/exist.md', { name: 'r.md', buf: Buffer.from(`token: ${key}`) })
    assert.equal(uploads[0].name, 'r.md')
    assert.ok(!uploads[0].text.includes(key))
  } finally { globalThis.fetch = realFetch }
})

test('her sync-codex 边界：标记不成对拒绝写；同一时刻的备份不覆盖最早的原文件；AGENTS.md 是符号链接时写真实文件、链接保留', () => {
  const brain = tmp()
  fs.writeFileSync(path.join(brain, 'CORE.md'), '# CORE\n我是 用户\n')
  const dir = tmp()
  const file = path.join(dir, 'AGENTS.md')
  fs.writeFileSync(file, `# 规则\n\n${START}\n旧的\n`) // END 被手删了
  assert.equal(markerState(read(file)), 'broken')
  assert.equal(syncCodex({ file, root: brain }), 'broken')
  assert.equal(syncCodex({ file, root: brain, onlyIfMarked: true }), 'broken')
  assert.equal(read(file), `# 规则\n\n${START}\n旧的\n`)
  assert.throws(() => replaceBlock(`${START}\n${START}\n${END}`, 'x'), /不成对/)
  assert.equal(markerState(`${END}\n${START}`), 'broken')
  // 备份：同一秒内第二次（用户删掉标记后重跑）不覆盖第一份
  const now = new Date('2026-12-13T10:00:00+08:00')
  fs.writeFileSync(file, '# 原始内容\n')
  assert.equal(syncCodex({ file, root: brain, now }), 'written')
  fs.writeFileSync(file, '# 第二版\n')
  assert.equal(syncCodex({ file, root: brain, now }), 'written')
  assert.equal(read(`${file}.bak-20261213100000`), '# 原始内容\n')
  // 符号链接（dotfiles 仓库）
  const dot = tmp()
  const realFile = path.join(dot, 'AGENTS.md'); fs.writeFileSync(realFile, '# dotfiles 里的\n')
  const link = path.join(tmp(), 'AGENTS.md'); fs.symlinkSync(realFile, link)
  assert.equal(syncCodex({ file: link, root: brain, now }), 'written')
  assert.ok(fs.lstatSync(link).isSymbolicLink())
  assert.match(read(realFile), /# dotfiles 里的[\s\S]*我是 用户/)
})
