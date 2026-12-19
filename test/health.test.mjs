import '../scripts/test-env.mjs' // 必须第一个：隔离 HER_HOME / HER_BRAIN
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { health, healthChange, healthCard, healthLines, CRITICAL } from '../src/infrastructure/health.mjs'
import { readOverrides, config } from '../src/infrastructure/config.mjs'
import { ChatDaemon } from '../src/core/daemon.mjs'
import { runCycle, gateStatusLine, setGate, missingScope } from '../src/life/initiative/index.mjs'
import { loadGateState } from '../src/life/initiative/state.mjs'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'her-health-'))
const okFacts = () => ({
  configError: null, jobsCfg: { todo: {} }, jobs: { jobs: { todo: { lastSuccessDate: '2026-12-14' } } },
  lark: { ok: true }, extraLark: [{ name: 'studio', profile: 'studio', st: { ok: true } }], feishuSecret: true,
  fallback: { enabled: true, st: {}, secretLines: [], login: { ok: true, text: 'Logged in' } },
  mail: [{ id: 'gmail', address: 'a@b.c', ok: true, detail: 'token 正常' }],
  gate: { st: { unauthorized: {} }, keyOk: true }, voiceKey: true, companionMailToken: true,
})

test('health：全部正常；各项失败给出 key / 说明；没查的不出现；claude 和任务是 own（不进健康卡片）', () => {
  const ok = health(okFacts())
  assert.ok(ok.every((x) => x.ok))
  assert.deepEqual(ok.map((x) => x.key), ['config', 'lark', 'lark:studio', 'feishu-bot', 'claude', 'gpt-fallback', 'codex-agents', 'job:todo', 'mail:gmail', 'bailian', 'voice', 'companion-mail'])
  const f = okFacts()
  f.configError = '~/.her/config.json 不是合法 JSON'
  f.lark = { ok: false, tokenStatus: 'expired' }
  f.fallback.st = { outage: true, since: Date.parse('2026-12-14T12:30:00+08:00') }
  f.jobs.jobs.todo = { lastSuccessDate: '2026-12-13', attempts: { date: '2026-12-14', since: 1, count: 2, lastAt: 2 }, lastError: { message: 'boom' } }
  f.mail[0] = { id: 'gmail', address: 'a@b.c', ok: false, detail: 'invalid_grant' }
  f.gate.st.unauthorized = { calendar: { at: 1, error: '缺权限 calendar:calendar.event:read' } }
  const bad = Object.fromEntries(health(f).filter((x) => !x.ok).map((x) => [x.key, x]))
  assert.deepEqual(Object.keys(bad).sort(), ['claude', 'config', 'gate:calendar', 'job:todo', 'lark', 'mail:gmail'])
  assert.match(bad.config.detail, /默认值/)
  assert.match(bad.lark.detail, /lark-cli auth login.*expired/)
  assert.match(bad['gate:calendar'].detail, /未授权.*calendar:calendar\.event:read/)
  assert.match(bad['job:todo'].detail, /连续失败 2 次.*boom/)
  assert.ok(bad.claude.own && bad['job:todo'].own)
  assert.deepEqual(health({ configError: null }).map((x) => x.key), ['config'])
  assert.deepEqual(CRITICAL, ['config', 'lark', 'feishu-bot', 'claude'])
  assert.match(healthLines(health(f)).join('\n'), /6 项异常[\s\S]*✗ 配置文件/)
})

test('healthChange / healthCard：只在失败集合变化时有内容；own 不算；伙伴口吻 / 中性', () => {
  const list = (bad) => [{ key: 'lark', ok: !bad.includes('lark'), label: '飞书用户登录', detail: '运行 lark-cli auth login' }, { key: 'mail:g', ok: !bad.includes('mail'), label: '邮箱 a', detail: 'invalid_grant' }, { key: 'claude', ok: false, label: 'Claude', detail: 'x', own: true }]
  let ch = healthChange({}, list([]))
  assert.equal(ch.changed, false)
  ch = healthChange({}, list(['lark']))
  assert.deepEqual([ch.changed, ch.degraded.map((x) => x.key), Object.keys(ch.failing)], [true, ['lark'], ['lark']])
  let c = healthCard(ch)
  assert.match(c.title, /^有 1 处/)
  assert.match(c.md, /✗ \*\*飞书用户登录\*\*：运行 lark-cli auth login/)
  assert.equal(healthChange(ch.failing, list(['lark'])).changed, false) // 没变：不再报
  ch = healthChange({ lark: '飞书用户登录' }, list(['mail']))
  c = healthCard(ch, { maid: false })
  assert.match(c.title, /her：1 项异常/)
  assert.match(c.md, /✓ \*\*飞书用户登录\*\* 恢复了/)
  ch = healthChange({ 'mail:g': '邮箱 a' }, list([]))
  c = healthCard(ch)
  assert.deepEqual([c.title, c.template], ['都恢复正常了', 'green'])
})

test('her chat 健康检查：启动后第一次查、失败集合变化才推卡片（卡片发失败下次再报）', async () => {
  const dir = tmp()
  let t = Date.parse('2026-12-14T10:00:00+08:00')
  let bad = ['lark']
  const sent = []
  let fail = false
  const io = { send: async (title, md) => { if (fail) throw new Error('飞书 500'); sent.push({ title, md }) }, reply: async () => [] }
  const list = () => [{ key: 'lark', ok: !bad.includes('lark'), label: '飞书用户登录', detail: '重新登录' }, { key: 'config', ok: !bad.includes('config'), label: '配置文件', detail: '坏了' }]
  const d = new ChatDaemon({ io, cfg: { ...config.chat, cwd: dir }, stateFile: path.join(dir, 'state.json'), now: () => t, catchUp: false, mcpConfig: false, contextFn: () => '', handoffFn: async () => null, health: async () => list() })
  await d.cap.health.check('test')
  assert.equal(sent.length, 1)
  assert.match(sent[0].md, /飞书用户登录/)
  await d.cap.health.check('test')
  assert.equal(sent.length, 1)
  bad = ['lark', 'config']
  fail = true
  await d.cap.health.check('test')
  assert.equal(sent.length, 1)
  fail = false
  await d.cap.health.check('test') // 上次没发出去：照样报
  assert.equal(sent.length, 2)
  assert.match(sent[1].md, /配置文件[\s\S]*另外还有 1 项/)
  bad = []
  await d.cap.health.check('test')
  assert.equal(sent.at(-1).title, 'her：已恢复') // 没有 Companion：中性口吻
  assert.deepEqual(d.state.health.failing, {})
})

test('配置：config.json 不存在 = 正常；坏 JSON / 不是对象 → 报错（用默认值，不静默）', () => {
  const dir = tmp()
  assert.deepEqual(readOverrides(path.join(dir, 'none.json')), { over: {}, error: null })
  fs.writeFileSync(path.join(dir, 'bad.json'), '{ "jobs": { "todo": { "at": "09:00" }, }')
  const r = readOverrides(path.join(dir, 'bad.json'))
  assert.deepEqual(r.over, {})
  assert.match(r.error, /不是合法 JSON.*默认值/)
  fs.writeFileSync(path.join(dir, 'arr.json'), '[1]')
  assert.match(readOverrides(path.join(dir, 'arr.json')).error, /不是 JSON 对象/)
  fs.writeFileSync(path.join(dir, 'ok.json'), '{"llm":{"small":"x"}}')
  assert.deepEqual(readOverrides(path.join(dir, 'ok.json')), { over: { llm: { small: 'x' } }, error: null })
})

test('gate：来源报 missing_scope → 标记未授权、停止拉取，6 小时后悄悄再试，授权恢复后继续；/companion gate on 立刻重试', async () => {
  const dir = tmp()
  const stateFile = path.join(dir, 'state.json')
  const err = 'lark-cli calendar 失败（exit 3）：{ "ok": false, "identity": "user", "error": { "type": "authorization", "subtype": "missing_scope", "message": "missing required scope(s): calendar:calendar.event:read", "hint": "x" } }'
  assert.equal(missingScope(err).scope, 'calendar:calendar.event:read')
  assert.equal(missingScope('ECONNRESET'), null)
  let calls = 0, authorized = false
  const deps = {
    cfg: { ...config.gate, enabled: true, sources: {} }, companionCfg: config.companion, stateFile, decisionsFile: path.join(dir, 'd.jsonl'), feedbackFile: path.join(dir, 'f.jsonl'), root: dir,
    sources: { calendar: async () => { calls++; if (!authorized) throw new Error(err); return { events: [] } } }, companionState: () => ({ sent: [] }),
  }
  const T = Date.parse('2026-12-14T10:00:00+08:00')
  await runCycle({ now: new Date(T), deps })
  let st = loadGateState(stateFile)
  assert.match(st.unauthorized.calendar.error, /calendar:calendar\.event:read/)
  assert.match(gateStatusLine({ st, cfg: deps.cfg, now: new Date(T) }), /日历 未授权/)
  await runCycle({ now: new Date(T + 180000), deps })
  await runCycle({ now: new Date(T + 3 * 3600000), deps })
  assert.equal(calls, 1) // 停止拉取
  authorized = true
  await runCycle({ now: new Date(T + 6 * 3600000 + 1), deps })
  assert.equal(calls, 2)
  st = loadGateState(stateFile)
  assert.deepEqual(st.unauthorized, {})
  // /companion gate on：清掉未授权标记
  authorized = false
  await runCycle({ now: new Date(T + 7 * 3600000), deps })
  assert.ok(loadGateState(stateFile).unauthorized.calendar)
  setGate(true, { stateFile, cfg: deps.cfg })
  assert.deepEqual(loadGateState(stateFile).unauthorized, {})
})
