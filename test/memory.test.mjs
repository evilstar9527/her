import '../scripts/test-env.mjs' // 必须第一个：隔离 HER_HOME / HER_BRAIN
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { preference, generalPreferences, prefsBlock, appendJournalSubsection, commitBrain } from '../src/memory/brain.mjs'
import { DEFAULT_PREFS, formatEntry, appendEntry, removeEntry, prefer } from '../src/memory/preferences.mjs'
import { handle, serve } from '../src/channels/mcp/brain-server.mjs'
import { PassThrough } from 'node:stream'
import { digestPrompt, wantsNoLinks, stripGithubLinks } from '../src/tasks/scheduled/repo-digest.mjs'
import { DEFAULT_STYLE } from '../src/tasks/scheduled/daily-report.mjs'
import { changedMemories, renderInbox } from '../src/memory/distill.mjs'
import { buildChatContext, threadContext, openTodos, handoff, readTranscript, findTranscript, projectDirName, CONTEXT_MAX } from '../src/memory/work-context.mjs'

const tmp = (p = 'her-mem-') => fs.mkdtempSync(path.join(os.tmpdir(), p))
const read = (...p) => fs.readFileSync(path.join(...p), 'utf8')
const gitInit = (root) => {
  const git = (...a) => execFileSync('git', ['-C', root, ...a], { encoding: 'utf8' })
  git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't')
  fs.writeFileSync(path.join(root, 'README.md'), '# brain\n')
  git('add', '-A'); git('commit', '-qm', 'init')
  return git
}
const NOW = new Date('2026-12-13T10:00:00+08:00')
const call = (root, name, args) => handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, { root, now: NOW })

// ---------------- preference() ----------------
test('preference()：默认值、非 dry-run 写入默认、已有文件优先、兼容旧路径 rubric/daily-report-style.md', () => {
  const root = tmp()
  assert.equal(preference('todo.md', 'DEF', { root }), 'DEF')
  assert.ok(!fs.existsSync(path.join(root, 'preferences/todo.md'))) // dry-run 不写
  preference('todo.md', 'DEF', { root, write: true })
  assert.equal(read(root, 'preferences/todo.md'), 'DEF\n')
  fs.writeFileSync(path.join(root, 'preferences/todo.md'), '- 我改过的\n')
  assert.equal(preference('todo.md', 'DEF', { root, write: true }), '- 我改过的\n')
  // 旧路径：新文件不存在时读旧的，也不写默认
  fs.mkdirSync(path.join(root, 'rubric'))
  fs.writeFileSync(path.join(root, 'rubric/daily-report-style.md'), '旧风格\n')
  assert.equal(preference('daily-report.md', DEFAULT_STYLE, { root, write: true }), '旧风格\n')
  assert.ok(!fs.existsSync(path.join(root, 'preferences/daily-report.md')))
  fs.writeFileSync(path.join(root, 'preferences/daily-report.md'), '新风格\n')
  assert.equal(preference('daily-report.md', DEFAULT_STYLE, { root }), '新风格\n')
})

test('generalPreferences：没有返回空串，有则带标题；超 3000 字符时保留开头和结尾（新条目追加在末尾，不能先被截掉）', () => {
  const root = tmp()
  assert.equal(generalPreferences({ root }), '')
  fs.mkdirSync(path.join(root, 'preferences'))
  fs.writeFileSync(path.join(root, 'preferences/general.md'), '# 通用偏好\n' + 'x'.repeat(5000) + '\n- 最新的偏好 <!-- pref:abcdef -->')
  const g = generalPreferences({ root })
  assert.match(g, /^### 通用偏好（brain\/preferences\/general\.md）\n# 通用偏好/)
  assert.match(g, /中间省略[\s\S]*- 最新的偏好 <!-- pref:abcdef -->$/)
  assert.ok(g.length < 3100)
})

test('prefsBlock：通用偏好在前、场景偏好在后，写明场景偏好优先', () => {
  const b = prefsBlock('写法', 'daily-report.md', '- 场景规则', '### 通用偏好（brain/preferences/general.md）\n- 通用规则')
  assert.match(b, /^## 写法（严格遵守下面的偏好；场景偏好优先于通用偏好/)
  assert.ok(b.indexOf('通用规则') < b.indexOf('场景规则'))
  assert.match(b, /### 场景偏好（brain\/preferences\/daily-report\.md）\n- 场景规则/)
  assert.ok(!prefsBlock('写法', 'x.md', '- a').includes('通用偏好（'))
})

test('默认偏好内容：日报含"只写 Alpha"；代码库日报含格式规则', () => {
  assert.equal(DEFAULT_STYLE, DEFAULT_PREFS['daily-report'])
  assert.match(DEFAULT_STYLE, /只写 Alpha/)
  for (const s of ['每条一行（不超过 60 字）', '第一人称"我"', '不写任何链接、URL 或 PR 编号', '最多 3 条', '不要标题行、开场白']) assert.ok(DEFAULT_PREFS['repo-digest'].includes(s), s)
  assert.match(DEFAULT_PREFS.todo, /原消息链接/)
})

// ---------------- repo-digest prompt ----------------
test('repo-digest：prompt 带偏好全文、只留数据说明和章节骨架，不含硬编码格式规则；剥链接只在偏好要求时生效', () => {
  const prefs = '# 代码库日报偏好\n\n- 用英文写\n- 每人最多两行\n'
  const p = digestPrompt({ label: 'L', me: 'demo-user', prefs, general: '### 通用偏好（brain/preferences/general.md）\n- 少废话', stats: 'S', material: 'M', attention: [] })
  assert.ok(p.includes(prefs.trim()))
  assert.match(p, /严格遵守下面的偏好/)
  assert.match(p, /### 谁做了什么[\s\S]*### 需要我注意的/)
  assert.match(p, /少废话/)
  assert.ok(p.indexOf('少废话') < p.indexOf('每人最多两行')) // 通用在前，场景在后
  assert.match(p, /场景偏好优先于通用偏好/)
  for (const rule of ['60 字', '第一人称', '不要写任何链接', '30 秒', '开场白', '3-8 条']) assert.ok(!p.includes(rule), rule)
  assert.equal(wantsNoLinks(DEFAULT_PREFS['repo-digest']), true)
  assert.equal(wantsNoLinks(prefs), false)
  assert.equal(wantsNoLinks('- 每条附上 PR 链接'), false)
  assert.equal(wantsNoLinks('- 别放链接'), true)
  // 只认明确的"不要链接"，"要链接、别只写编号"之类不算
  for (const l of ['- 以后代码库日报给我的 PR 附链接，不要只写编号', '- 附完整 PR 链接（不能只写 #编号）', '- 不要漏掉链接', '- 要带链接，别只写编号']) assert.equal(wantsNoLinks(l), false, l)
  for (const l of ['- 不写任何链接 / URL / PR 编号（覆盖"提到 PR 必附完整链接"的通用偏好）', '- 链接一律不要写', '- 不要附链接', '- No links']) assert.equal(wantsNoLinks(l), true, l)
  assert.equal(stripGithubLinks('改了 X（https://github.com/Example-Org/demo_backend/pull/1），完成'), '改了 X，完成')
})

// ---------------- 偏好条目（纯函数） ----------------
test('偏好条目：格式、追加、删除', () => {
  const e = formatEntry({ id: 'abc123', preference: '回复\n用英文 -->', date: '2026-12-13', reason: '私聊 --> 纠正' })
  assert.equal(e, '- 回复 用英文 <!-- pref:abc123 2026-12-13 私聊 — 纠正 -->')
  assert.equal(appendEntry('# T\n\n> 说明\n', e), `# T\n\n> 说明\n\n${e}\n`)
  assert.equal(appendEntry(`# T\n\n${e}\n`, 'x'), `# T\n\n${e}\nx\n`)
  assert.deepEqual(removeEntry(`a\n${e}\nb`, 'abc123'), { md: 'a\nb', removed: e })
  assert.equal(removeEntry('a', 'abc123').removed, null)
})

// ---------------- MCP brain_prefer / brain_forget ----------------
test('brain_prefer：新建带标题的文件并追加、git commit；replaces 覆盖旧条目；brain_forget 撤销', async () => {
  const root = tmp()
  const git = gitInit(root)
  const r1 = (await call(root, 'brain_prefer', { topic: 'general', preference: '回复我都用中文', reason: '私聊里说的' })).result
  assert.equal(r1.isError, false, r1.content[0].text)
  const id1 = r1.content[0].text.match(/id: ([0-9a-f]{6})/)[1]
  const f = read(root, 'preferences/general.md')
  assert.match(f, /^# 通用偏好\n/)
  assert.match(f, new RegExp(`^- 回复我都用中文 <!-- pref:${id1} 2026-12-13 私聊里说的 -->$`, 'm'))
  assert.equal(git('log', '-1', '--format=%s').trim(), 'pref(general): 回复我都用中文')
  assert.match(r1.content[0].text, new RegExp(`brain_forget\\("${id1}"\\)`))

  const r2 = (await call(root, 'brain_prefer', { topic: 'general', preference: '回复我都用英文', replaces: id1 })).result
  assert.equal(r2.isError, false)
  const id2 = r2.content[0].text.match(/id: ([0-9a-f]{6})/)[1]
  assert.notEqual(id1, id2)
  assert.match(r2.content[0].text, /已删除被覆盖的旧条目/)
  const f2 = read(root, 'preferences/general.md')
  assert.ok(!f2.includes(id1) && !f2.includes('中文'))
  assert.match(f2, /回复我都用英文 <!-- pref:/)
  assert.equal(git('status', '--short').trim(), '')

  const r3 = (await call(root, 'brain_forget', { id: id2 })).result
  assert.equal(r3.isError, false)
  assert.ok(!read(root, 'preferences/general.md').includes('英文'))
  assert.equal(git('log', '-1', '--format=%s').trim(), `pref: 撤销 ${id2}`)
  assert.equal((await call(root, 'brain_forget', { id: id2 })).result.isError, true) // 已经删了
  assert.equal((await call(root, 'brain_forget', { id: 'zzz' })).result.isError, true)
})

test('brain_prefer：已知 topic 以默认偏好打底、daily-report 以旧路径打底；拒绝密钥值、非法 topic、空偏好', async () => {
  const root = tmp()
  await call(root, 'brain_prefer', { topic: 'repo-digest', preference: '我的部分最多 5 条' })
  const rd = read(root, 'preferences/repo-digest.md')
  assert.ok(rd.startsWith(DEFAULT_PREFS['repo-digest'].trim()))
  assert.match(rd.trimEnd().split('\n').at(-1), /^- 我的部分最多 5 条 <!-- pref:[0-9a-f]{6} 2026-12-13 -->$/)
  fs.mkdirSync(path.join(root, 'rubric'))
  fs.writeFileSync(path.join(root, 'rubric/daily-report-style.md'), '# 旧日报风格\n\n- 旧规则\n')
  await call(root, 'brain_prefer', { topic: 'daily-report', preference: '别写周末' })
  assert.match(read(root, 'preferences/daily-report.md'), /^# 旧日报风格\n\n- 旧规则\n- 别写周末 <!-- pref:/)
  await call(root, 'brain_prefer', { topic: 'coding', preference: '优先写纯函数' })
  assert.match(read(root, 'preferences/coding.md'), /^# 偏好：coding\n/)
  for (const args of [
    { topic: 'general', preference: '我的 token: ghp_abcdef' + 'x'.repeat(26) },
    { topic: 'general', preference: 'x', reason: '密码 Demo7fK2Test9bR3' },
    { topic: '../etc', preference: 'x' },
    { topic: 'A B', preference: 'x' },
    { topic: 'general', preference: '  ' },
    { topic: 'general', preference: 'x', replaces: '../../' },
  ]) assert.equal((await call(root, 'brain_prefer', args)).result.isError, true, JSON.stringify(args))
  assert.ok(!fs.existsSync(path.join(root, 'preferences/general.md')))
})

test('brain_search / brain_read 能搜到 preferences/ 和 journal/', async () => {
  const root = tmp()
  await call(root, 'brain_prefer', { topic: 'communication', preference: '汇报先给结论' })
  appendJournalSubsection('2026-12-13', '私聊会话', '### abcd1234 · 10:00–11:00', '- 排查了 VPN 断流', root)
  assert.match(call(root, 'brain_search', { query: '结论' }).result.content[0].text, /preferences\/communication\.md/)
  assert.match(call(root, 'brain_search', { query: 'VPN 断流' }).result.content[0].text, /journal\/2026-12-13\.md/)
  assert.match(call(root, 'brain_read', { path: 'preferences/communication.md' }).result.content[0].text, /汇报先给结论/)
})

// ---------------- 新会话上下文 ----------------
test('buildChatContext：记忆协议 + her context（情境）+ 话题专属部分；CLAUDE.md 未 import 时兜底带 CORE.md；情境截到 6000', () => {
  const root = tmp()
  const claudeMd = path.join(tmp(), 'CLAUDE.md')
  fs.writeFileSync(claudeMd, '# 全局\n')
  fs.writeFileSync(path.join(root, 'CORE.md'), '# CORE\n我是 用户\n')
  fs.mkdirSync(path.join(root, 'preferences'))
  fs.writeFileSync(path.join(root, 'preferences/general.md'), '- 简洁\n')
  fs.writeFileSync(path.join(root, 'todo.md'), '# Todo\n\n## P0 · 今天必须处理\n\n- [ ] **修线上** — 原因 <!-- id:t-1 -->\n- [x] 已完成的 <!-- id:t-2 -->\n')
  fs.mkdirSync(path.join(root, 'journal'))
  fs.writeFileSync(path.join(root, 'journal/2026-12-13.md'), `# 2026-12-13\n\n## 代码库变化\n\n**统计行** · 9 个仓库\n\n${'变'.repeat(3000)}\n`)
  appendJournalSubsection('2026-12-12', '私聊会话', '### 22222222 · 2026-12-12 20:00–21:00', '- 未完成：VPN 订阅迁移', root)
  const ctx = buildChatContext({ root, now: NOW, claudeMd })
  assert.match(ctx, /## 记忆协议[\s\S]*brain_prefer[\s\S]*replaces[\s\S]*📝 记住了[\s\S]*撤销[\s\S]*brain_forget[\s\S]*brain_remember[\s\S]*不要把偏好写进 Claude 自动记忆目录/)
  assert.match(ctx, /见下方「我是谁」/)
  assert.match(ctx, /## 我是谁（brain\/CORE\.md）\n# CORE\n我是 用户[\s\S]*- 简洁/)
  assert.match(ctx, /## 当前情境（2026-12-13 10:00 星期日/)
  assert.match(ctx, /- \[P0\] 修线上/)
  assert.ok(!ctx.includes('已完成的') && !ctx.includes('id:t-1') && !ctx.includes('原因'))
  assert.match(ctx, /代码库日报已推送：\*\*统计行\*\* · 9 个仓库/)
  assert.ok(!ctx.includes('变变变')) // 只要首段统计行，不塞正文
  assert.match(ctx, /22222222 · 2026-12-12 20:00–21:00：未完成：VPN 订阅迁移/)
  assert.ok(!ctx.includes('此话题之前的交接摘要') && !ctx.includes('最近会话摘要'))
  // 重开：带此话题的交接摘要 + 会话记录路径；新会话：最近关闭的话题摘要（≤600 字）
  const thread = { key: 'om_t', title: '查 VPN', sessionId: 'sess-1', handoffSummary: '- 换了端口' }
  const recent = [{ key: 'om_r', title: '写周报', sessionId: 'sess-2', closedAt: NOW.getTime(), handoffSummary: '- 写完一半' + 'x'.repeat(800) }]
  const reopen = buildChatContext({ root, now: NOW, claudeMd, mode: 'reopen', thread, recent, transcriptOf: (sid) => `/p/${sid}.jsonl` })
  assert.match(reopen, /## 此话题之前的交接摘要\n这是此话题之前的交接摘要（话题「查 VPN」，原会话已关闭，需要细节可读会话记录 \/p\/sess-1\.jsonl）：\n- 换了端口/)
  assert.match(reopen, /## 最近会话摘要[\s\S]*### 话题「写周报」（2026-12-13 10:00 关闭，需要细节可读会话记录 \/p\/sess-2\.jsonl）\n- 写完一半x+…/)
  assert.ok((reopen.match(/x/g) || []).length <= 600)
  assert.equal(threadContext({ mode: 'resume', thread, recent }), '') // 续会话：话题历史就在会话里，不重复带
  // 重开时话题的当前会话已清空：会话记录路径取 pastSessions 里的旧会话
  const reset = { ...thread, sessionId: null, pastSessions: ['sess-0', 'sess-1'] }
  assert.match(threadContext({ mode: 'reopen', thread: reset, transcriptOf: (sid) => `/p/${sid}.jsonl` }), /原会话已关闭，需要细节可读会话记录 \/p\/sess-1\.jsonl）/)
  // 全局 CLAUDE.md 已 import：不再重复带 CORE
  fs.writeFileSync(claudeMd, '@~/brain/CORE.md\n@~/brain/preferences/general.md\n')
  const ctx2 = buildChatContext({ root, now: NOW, claudeMd })
  assert.match(ctx2, /已通过全局 CLAUDE\.md 加载/)
  assert.ok(!ctx2.includes('我是 用户'))
  // 情境总长截断
  fs.writeFileSync(path.join(root, 'todo.md'), `## P1\n${'- [ ] **很长的待办 xxxxxxxxxxxxxxxxxxxxxxxx**\n'.repeat(400)}`)
  const big = buildChatContext({ root, now: NOW, claudeMd })
  const situ = big.slice(big.indexOf('## 当前情境'))
  assert.ok(situ.length <= CONTEXT_MAX, String(situ.length))
  assert.match(situ, /…还有 \d+ 项（brain\/todo\.md）/)
  assert.match(situ, /最近的会话/) // 砍的是待办，不是后面的段
})

test('openTodos', () => {
  assert.equal(openTodos('## P1\n- [x] a\n## P2\n- [ ] b <!-- id:t-9 -->'), '## P2\n- [ ] b')
})

// ---------------- 交接摘要 ----------------
const line = (o) => JSON.stringify(o)
function fakeTranscript(projects, cwd, sid, turns) {
  const dir = path.join(projects, projectDirName(cwd))
  fs.mkdirSync(dir, { recursive: true })
  const rows = turns.flatMap(([u, a], i) => [
    line({ type: 'user', timestamp: `2026-12-13T0${i}:00:00Z`, message: { content: u } }),
    line({ type: 'assistant', timestamp: `2026-12-13T0${i}:00:30Z`, message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] } }),
    line({ type: 'user', timestamp: `2026-12-13T0${i}:00:40Z`, message: { content: [{ type: 'tool_result', content: '工具输出不该进摘要' }] } }),
    line({ type: 'assistant', timestamp: `2026-12-13T0${i}:01:00Z`, message: { stop_reason: 'end_turn', content: [{ type: 'text', text: a }] } }),
  ])
  fs.writeFileSync(path.join(dir, `${sid}.jsonl`), rows.join('\n') + '\n')
}

test('handoff：读旧会话 jsonl（用户消息 + 助手最终文字）→ 小模型要点 → 追加到 journal「## 私聊会话」并 commit；失败抛给调用方', async () => {
  const root = tmp()
  const git = gitInit(root)
  const projects = tmp('her-proj-')
  const cwd = '/Users/x'
  const sid = 'aaaabbbb-1111-2222-3333-444455556666'
  fakeTranscript(projects, cwd, sid, [['帮我查 VPN 为什么断', '是 Reality 端口被封，已换端口'], ['再把订阅更新一下', '订阅已更新，Clash Verge 需要手动刷新']])
  assert.equal(findTranscript(sid, '/elsewhere', projects), path.join(projects, '-Users-x', `${sid}.jsonl`)) // cwd 对不上时扫描全部目录
  let prompt = '', opts = null
  const askFn = async (p, o) => { prompt = p; opts = o; return '- 查清 VPN 断流：Reality 端口被封，已换端口\n- 未完成：Clash Verge 手动刷新订阅' }
  const startedAt = Date.parse('2026-12-12T22:00:00+08:00'), lastActiveAt = Date.parse('2026-12-12T23:40:00+08:00')
  const r = await handoff({ sessionId: sid, startedAt, lastActiveAt, cwd, topic: '查 VPN 为什么断' }, { root, projectsRoot: projects, askFn, timeoutMs: 90000 })
  assert.match(prompt, /我：帮我查 VPN 为什么断\n助手：是 Reality 端口被封/)
  assert.ok(!prompt.includes('工具输出不该进摘要'))
  assert.match(prompt, /3-8 条/)
  assert.equal(opts.timeoutMs, 90000)
  assert.equal(r.date, '2026-12-13') // 时间范围取自会话记录本身（第一条 08:00、最后一条 09:01，+08:00），记在会话开始那天
  assert.match(r.text, /^### aaaabbbb · 2026-12-13 08:00–09:01 · 查 VPN 为什么断\n\n- 查清 VPN 断流/) // 小节标题带话题首句
  assert.match(r.summary, /^- 查清 VPN 断流/)
  const j = read(root, 'journal/2026-12-13.md')
  assert.match(j, /## 私聊会话\n\n### aaaabbbb · 2026-12-13 08:00–09:01 · 查 VPN 为什么断\n\n- 查清 VPN 断流/)
  assert.equal(git('log', '-1', '--format=%s').trim(), 'her chat 交接 aaaabbbb')
  // 第二个会话：追加而不是替换；同一会话重复交接不重复写、也不再调模型（直接读回已写的）
  const sid2 = 'ccccdddd-0000'
  fakeTranscript(projects, cwd, sid2, [['第二个会话', '好的']])
  let calls = 0
  const ask2 = async () => { calls++; return '- 第二个' }
  await handoff({ sessionId: sid2, cwd }, { root, projectsRoot: projects, askFn: ask2 })
  const again = await handoff({ sessionId: sid2, cwd }, { root, projectsRoot: projects, askFn: ask2 })
  assert.equal(calls, 1)
  assert.equal(again.reused, true)
  assert.equal(again.summary, '- 第二个')
  const j2 = read(root, 'journal/2026-12-13.md')
  assert.match(j2, /### aaaabbbb[\s\S]*### ccccdddd · 2026-12-13 08:00–08:01\n\n- 第二个/)
  assert.equal(j2.split('### ccccdddd').length, 2)
  assert.equal(await handoff({ sessionId: 'nope', cwd }, { root, projectsRoot: projects, askFn }), null) // 找不到记录
  // 轮数未知（升级前的会话）：checkShort 时按会话记录判断短会话，短的不写、不调模型
  const sid3 = 'eeeeffff-0000'
  fakeTranscript(projects, cwd, sid3, [['在吗', '在']])
  assert.equal(await handoff({ sessionId: sid3, cwd, checkShort: true }, { root, projectsRoot: projects, askFn: async () => { throw new Error('不该调模型') } }), null)
  await assert.rejects(handoff({ sessionId: sid, startedAt, lastActiveAt, cwd }, { root, projectsRoot: projects, askFn: async () => { throw new Error('超时') } }), /超时/)
})

test('handoff 增量：after 之后的部分才总结，cont 标"续"、带 end；新增部分是短会话时 partial / cont 都先不写', async () => {
  const root = tmp(); gitInit(root)
  const projects = tmp('her-proj-')
  const cwd = '/Users/x'
  const sid = 'abcd1234-1111-2222-3333-444455556666'
  fakeTranscript(projects, cwd, sid, [['帮我查 VPN 为什么断了一晚上', '是 Reality 端口被封，已换端口'], ['再把订阅更新一下，顺便测速', '订阅已更新，测速正常'], ['换成香港节点', '已切换到香港节点']])
  const prompts = []
  const askFn = async (p) => { prompts.push(p); return `- 第 ${prompts.length} 段` }
  const r1 = await handoff({ sessionId: sid, cwd, topic: '查 VPN', partial: true }, { root, projectsRoot: projects, askFn })
  assert.equal(r1.end, '2026-12-13T02:01:00Z')
  const r2 = await handoff({ sessionId: sid, cwd, topic: '查 VPN', after: '2026-12-13T00:01:00Z', cont: true }, { root, projectsRoot: projects, askFn })
  assert.match(r2.text, /^### abcd1234 · 2026-12-13 09:00–10:01 · 查 VPN（续）\n\n- 第 2 段/)
  assert.doesNotMatch(prompts[1], /Reality/)
  assert.match(prompts[1], /接着之前的部分/)
  assert.equal(await handoff({ sessionId: sid, cwd, after: r1.end, cont: true }, { root, projectsRoot: projects, askFn }), null) // 之后没有新内容
  assert.equal(await handoff({ sessionId: sid, cwd, after: '2026-12-13T01:01:00Z', partial: true }, { root, projectsRoot: projects, askFn }), null) // 只剩一句"换成香港节点"：短，先不写
  assert.equal(prompts.length, 2)
})

test('readTranscript：超长时保留开头和结尾，约 15k 字符', async () => {
  const projects = tmp('her-proj-')
  fakeTranscript(projects, '/u', 's1', Array.from({ length: 9 }, (_, i) => [`问题${i} ${'q'.repeat(350)}`, `回答${i} ${'a'.repeat(650)}`]))
  const t = await readTranscript(path.join(projects, '-u', 's1.jsonl'), 3000)
  assert.ok(t.length <= 3100)
  assert.match(t, /^我：问题0/)
  assert.match(t, /中间省略/)
  assert.match(t, /回答8 a+$/)
})

// ---------------- distill 扫描全部记忆目录 ----------------
test('distill：默认扫描 ~/.claude/projects 下所有项目的 memory；偏好候选标明建议写入 preferences/<topic>.md', () => {
  const projects = tmp('her-proj-')
  for (const d of ['-Users-x-Example-Org-demo', '-Users-x-legacyapp', '-Users-x', '-Users-x-work-foo']) {
    fs.mkdirSync(path.join(projects, d, 'memory'), { recursive: true })
    fs.writeFileSync(path.join(projects, d, 'memory', 'm.md'), d)
  }
  fs.mkdirSync(path.join(projects, '-Users-x-nomem'))
  const from = new Date(Date.now() - 60000), to = new Date(Date.now() + 60000)
  assert.equal(changedMemories(from, to, projects).length, 4)
  assert.deepEqual(changedMemories(from, to, projects, 'Example-Org').map((f) => path.basename(path.dirname(path.dirname(f)))), ['-Users-x-Example-Org-demo'])
  const md = renderInbox([
    { target: 'preferences/coding.md', action: '新增', kind: '偏好', content: '- 优先纯函数', reason: '反复纠正', source: 'a.md' },
    { target: 'infra/vpn.md', action: '修改', kind: '知识', content: 'x', reason: 'y', source: 'b.md' },
  ])
  assert.match(md, /### 1\. 建议新增 → preferences\/coding\.md（偏好）\n- 偏好：建议写入 preferences\/coding\.md/)
  assert.match(md, /### 2\. 建议修改 → infra\/vpn\.md\n- 来源/)
})

test('serve：异步的 brain_prefer 也会应答，输入关闭后等它写完再结束', async () => {
  const root = tmp()
  const input = new PassThrough(), output = new PassThrough()
  const done = serve({ input, output, root })
  const lines = []
  output.on('data', (d) => lines.push(...d.toString().split('\n').filter(Boolean)))
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'brain_prefer', arguments: { topic: 'general', preference: '少用表格' } } }) + '\n')
  input.end(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }) + '\n')
  await done
  const msgs = lines.map((l) => JSON.parse(l))
  assert.deepEqual(msgs.map((m) => m.id).sort(), [1, 2])
  assert.match(msgs.find((m) => m.id === 1).result.content[0].text, /已写入 ~\/brain\/preferences\/general\.md/)
  assert.match(read(root, 'preferences/general.md'), /少用表格/)
})

// ---------------- brain git 并发 ----------------
test('brain_prefer 并发：同一进程里串行写入+提交，每条一个提交、提交信息对得上；全部提交成功', async () => {
  const root = tmp()
  const git = gitInit(root)
  const rs = await Promise.all([1, 2, 3, 4, 5].map((i) => prefer({ topic: 'general', preference: `并发偏好 ${i}` }, { root, now: NOW })))
  assert.deepEqual(rs.map((r) => r.committed), [true, true, true, true, true])
  const log = git('log', '--format=%s', '-5').trim().split('\n').reverse()
  assert.deepEqual(log, [1, 2, 3, 4, 5].map((i) => `pref(general): 并发偏好 ${i}`))
  for (let i = 1; i <= 5; i++) assert.match(git('show', '--format=', `HEAD~${5 - i}`), new RegExp(`\\+- 并发偏好 ${i} `))
  assert.equal(git('status', '--short').trim(), '')
})

test('commitBrain：撞上 index.lock（别的进程在提交）时退避重试；提交失败时 brain_prefer 回复"已生效、未提交"', async () => {
  const root = tmp()
  const git = gitInit(root)
  const lock = path.join(root, '.git', 'index.lock')
  fs.mkdirSync(path.join(root, 'notes'))
  fs.writeFileSync(path.join(root, 'notes/a.md'), 'a\n')
  fs.writeFileSync(lock, '')
  setTimeout(() => fs.rmSync(lock), 300)
  assert.equal(await commitBrain([path.join(root, 'notes/a.md')], 'retry ok', root, { delayMs: 100 }), true)
  assert.equal(git('log', '-1', '--format=%s').trim(), 'retry ok')
  fs.writeFileSync(lock, '') // 一直锁着：重试用尽
  const r = (await call(root, 'brain_prefer', { topic: 'general', preference: '锁住也要生效' })).result
  fs.rmSync(lock)
  assert.equal(r.isError, false)
  assert.match(r.content[0].text, /当场生效[\s\S]*偏好已生效（文件已写入），只是 git 提交失败/)
  assert.match(read(root, 'preferences/general.md'), /锁住也要生效/)
})

test('distill prompt：brain 目录约定用真实路径（小写领域目录、INDEX.md）', async () => {
  const projects = tmp('her-proj-')
  fs.mkdirSync(path.join(projects, '-Users-x', 'memory'), { recursive: true })
  fs.writeFileSync(path.join(projects, '-Users-x', 'memory', 'vpn.md'), '# VPN\n换了端口')
  let prompt = ''
  const { run } = await import('../src/memory/distill.mjs')
  await run({ date: '2026-12-13', explicitDate: false, now: new Date(Date.now() + 60000), jobState: { lastSuccessAt: new Date(Date.now() - 60000).toISOString() } }, { askJSON: async (p) => { prompt = p; return [] }, projectsRoot: projects, brainRoot: tmp(), codexRoot: tmp('her-codex-'), registry: path.join(tmp(), 'h.json'), ask: async () => { throw new Error('不该调模型') } })
  for (const s of ['INDEX.md', 'projects/example-org/demo_backend.md', 'projects/legacyapp/overview.md', 'projects/tools/', 'infra/personal.md']) assert.ok(prompt.includes(s), s)
  assert.ok(!prompt.includes('projects/Example-Org/') && !prompt.includes('projects/personal/'))
})
