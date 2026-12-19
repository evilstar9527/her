import '../scripts/test-env.mjs' // 必须第一个：隔离 HER_HOME / HER_BRAIN，HER_OFFLINE=1
// brain inbox 闭环：编号卡片、「合 1 3」/「丢 2」、受限合入；brain_search 默认不搜 inbox、近的 journal 靠前
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { parseInbox, targetOf, pendingEntries, removeEntries, reviewCard, parseInboxReply, inboxTarget, editAllowed, applyEdits, mergeEntry, handleInboxReply, dailyReview, loadReview, saveReview, chatInbox } from '../src/memory/inbox.mjs'
import { search, journalBoost } from '../src/memory/brain.mjs'
import { runJob } from '../src/infrastructure/scheduler/scheduler.mjs'
import { ChatDaemon } from '../src/core/daemon.mjs'
import { config } from '../src/infrastructure/config.mjs'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'her-inbox-'))
const read = (...p) => fs.readFileSync(path.join(...p), 'utf8')
const gitInit = (root) => {
  const git = (...a) => execFileSync('git', ['-C', root, ...a], { encoding: 'utf8' })
  git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't')
  fs.writeFileSync(path.join(root, 'README.md'), '# brain\n')
  git('add', '-A'); git('commit', '-qm', 'init')
  return git
}
const write = (root, rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text) }

// brain_remember 的正文没降级标题（里面有 "## "）；distill 段里每个 "### N." 一条
const INBOX_14 = `# Inbox 2026-12-14

> 候选更新，人工审阅后再合入 brain 正文。

## [mcp] 建议写入 secrets.md（2026-12-14 16:06）
- 原因：百炼 key 只记位置

| 阿里云百炼 | 钥匙串 her.bailian / api-key |

## [mcp] 建议写入 projects/example-org/demo_android.md（2026-12-14 17:04）
- 原因：CI 发版流程是长期事实

## CI Play 打包两条路径（2026-12-14 配好并验证）

- 内测走 play-internal-production.yml。

## distill（2026-12-14 22:00 起）

### 1. 建议新增 → infra/personal.md
- 来源：~/.claude/projects/x/memory/vpn.md
- 原因：VPN 换了端口

RackNerd Reality 端口改为 8443。

### 2. 建议修改 → preferences/coding.md（偏好）
- 偏好：建议写入 preferences/coding.md
- 原因：纠正

- 测试并发 ≤2
`
const INBOX_13 = `# Inbox 2026-12-13

> 候选更新，人工审阅后再合入 brain 正文。

## example.org 邮件 DNS（2026-12-13）
- DMARC 已加
`

test('parseInbox：[mcp] 条目里的 "## " 算正文；distill 段按 ### 拆；没有标记的文件按 ## 拆；目标文件从标题里取', () => {
  const es = parseInbox(INBOX_14)
  assert.deepEqual(es.map((e) => e.title), ['[mcp] 建议写入 secrets.md（2026-12-14 16:06）', '[mcp] 建议写入 projects/example-org/demo_android.md（2026-12-14 17:04）', '1. 建议新增 → infra/personal.md', '2. 建议修改 → preferences/coding.md（偏好）'])
  assert.deepEqual(es.map((e) => e.target), ['secrets.md', 'projects/example-org/demo_android.md', 'infra/personal.md', 'preferences/coding.md'])
  assert.match(es[1].text, /## CI Play 打包两条路径[\s\S]*内测走/)
  assert.ok(!es[1].text.includes('distill'))
  assert.deepEqual(parseInbox(INBOX_13).map((e) => [e.title, e.target]), [['example.org 邮件 DNS（2026-12-13）', null]])
  assert.equal(targetOf('[mcp] 建议写入 people.md（2026-12-14 10:00）'), 'people.md')
})

test('removeEntries：按内容哈希删（内容变了不删）；distill 段删光了连段标题一起删', () => {
  const es = parseInbox(INBOX_14)
  const r = removeEntries(INBOX_14, [es[0].hash, es[2].hash, 'nope'])
  assert.equal(r.removed.length, 2)
  assert.ok(!r.md.includes('secrets.md') && !r.md.includes('RackNerd'))
  assert.match(r.md, /## distill（2026-12-14 22:00 起）\n\n### 2\. 建议修改/)
  const r2 = removeEntries(r.md, [es[3].hash])
  assert.ok(!r2.md.includes('distill'))
  assert.match(r2.md, /^# Inbox 2026-12-14\n\n> 候选更新[\s\S]*## CI Play[\s\S]*内测走 play-internal-production\.yml。\n$/)
  assert.deepEqual(parseInbox(r2.md).map((e) => e.target), ['projects/example-org/demo_android.md'])
})

test('卡片 + 回复解析：编号从 1 开始、旧的在前；「合 1 3」「丢 2」「全合」「全丢」整句才认', () => {
  const root = tmp()
  write(root, 'inbox/2026-12-14.md', INBOX_14)
  write(root, 'inbox/2026-12-13.md', INBOX_13)
  write(root, 'inbox/notes.txt', 'x')
  const es = pendingEntries(root)
  assert.deepEqual(es.map((e) => e.file), ['inbox/2026-12-13.md', ...Array(4).fill('inbox/2026-12-14.md')])
  const c = reviewCard(es)
  assert.match(c.markdown, /^1\. \*\*example\.org 邮件 DNS（2026-12-13）\*\*（12-13）：DMARC 已加\n2\. \*\*→ secrets\.md\*\*（12-14）：百炼 key 只记位置/)
  assert.match(c.markdown, /回复这张卡片「合 1 3」/)
  assert.deepEqual(c.items.map((x) => x.n), [1, 2, 3, 4, 5])
  assert.match(reviewCard(es, { max: 2 }).markdown, /…还有 3 条/)
  assert.deepEqual(parseInboxReply('合 1 3'), { op: 'merge', nums: [1, 3] })
  assert.deepEqual(parseInboxReply(' 丢2、4，4 '), { op: 'drop', nums: [2, 4] })
  assert.deepEqual(parseInboxReply('全合'), { op: 'merge', all: true })
  assert.deepEqual(parseInboxReply('全丢。'), { op: 'drop', all: true })
  for (const t of ['合并一下', '合 1 再说', '把 1 合了', '丢', '全部合', '合 a']) assert.equal(parseInboxReply(t), null, t)
  const review = { at: 1000, cardIds: ['om_card'], items: c.items }
  assert.equal(inboxTarget({ replyTo: 'om_card' }, review, 2000), true)
  assert.equal(inboxTarget({ replyTo: 'om_other' }, review, 2000), false)
  assert.equal(inboxTarget({}, review, 2000), true) // 顶层直接发
  assert.equal(inboxTarget({ threadId: 'omt_x', rootId: 'om_x' }, review, 2000), false) // 话题里的回复：在跟别的会话说话
  assert.equal(inboxTarget({}, review, 1000 + 37 * 3600000), false) // 卡片太旧
  assert.equal(inboxTarget({ replyTo: 'om_card' }, { ...review, items: [] }, 2000), false)
})

test('applyEdits：只改允许的正文文件，old 必须恰好出现一次，不写密钥，全部校验通过才写', () => {
  const root = tmp()
  write(root, 'secrets.md', '# secrets\n\n| 名字 | 位置 |\n')
  write(root, 'people.md', '# 人物\n')
  assert.equal(editAllowed('secrets.md', 'secrets.md', root), true)
  assert.equal(editAllowed('people.md', 'secrets.md', root), false)
  assert.equal(editAllowed('INDEX.md', 'secrets.md', root), false) // 目标已存在：不碰 INDEX
  assert.equal(editAllowed('INDEX.md', 'projects/new.md', root), true) // 新建目标：可以登记进 INDEX
  assert.equal(editAllowed('people.md', null, root), true)
  for (const p of ['journal/2026-12-14.md', 'inbox/2026-12-14.md', 'companion/diary.md', 'todo.md', 'CORE.md', 'preferences/general.md', '../x.md', '.git/config', 'a.json']) assert.equal(editAllowed(p, null, root), false, p)
  assert.throws(() => applyEdits([{ path: 'people.md', old: '', new: 'x' }], 'secrets.md', root), /不允许改 people\.md/)
  assert.throws(() => applyEdits([{ path: 'secrets.md', old: '|', new: 'x' }], 'secrets.md', root), /出现 3 次/)
  assert.throws(() => applyEdits([{ path: 'secrets.md', old: '', new: `token ghp_${'a'.repeat(36)}` }], 'secrets.md', root), /密钥/)
  assert.throws(() => applyEdits([{ path: 'secrets.md', old: '| 名字 | 位置 |', new: '| 名字 | 位置 |\n| 百炼 | 钥匙串 |' }, { path: 'people.md', old: '', new: 'x' }], 'secrets.md', root), /不允许/)
  assert.equal(read(root, 'secrets.md'), '# secrets\n\n| 名字 | 位置 |\n') // 第二条不合法：第一条也没写
  const files = applyEdits([{ path: 'secrets.md', old: '| 名字 | 位置 |', new: '| 名字 | 位置 |\n| 百炼 | 钥匙串 her.bailian |' }, { path: 'secrets.md', old: '', new: '（来源：inbox/2026-12-14.md，2026-12-14）' }], 'secrets.md', root)
  assert.deepEqual(files, [path.join(root, 'secrets.md')])
  assert.equal(read(root, 'secrets.md'), '# secrets\n\n| 名字 | 位置 |\n| 百炼 | 钥匙串 her.bailian |\n\n（来源：inbox/2026-12-14.md，2026-12-14）\n')
})

test('「合 / 丢」：受限 askJSON（只有 brain_search / brain_read，没有 Bash）→ 改目标文件 + 从 inbox 删掉 + git 提交；丢只删；无效编号、没合成的留着', async () => {
  const root = tmp(); const git = gitInit(root)
  write(root, 'inbox/2026-12-14.md', INBOX_14)
  write(root, 'secrets.md', '# secrets\n\n| 名字 | 位置 |\n')
  git('add', '-A'); git('commit', '-qm', 'seed')
  const reviewFile = path.join(tmp(), 'review.json')
  const c = reviewCard(pendingEntries(root))
  saveReview({ at: 1000, cardIds: ['om_card'], items: c.items }, reviewFile)
  const asks = []
  const askFn = async (prompt, opts) => {
    asks.push({ prompt, opts })
    if (/secrets\.md（只能改这个文件/.test(prompt)) return { edits: [{ path: 'secrets.md', old: '| 名字 | 位置 |', new: '| 名字 | 位置 |\n| 阿里云百炼 | 钥匙串 her.bailian / api-key（来源：inbox/2026-12-14.md，2026-12-14） |' }], summary: 'secrets.md 加了百炼 key 的位置' }
    if (/infra\/personal\.md/.test(prompt)) return { edits: [], summary: '已经有了' }
    return { edits: [{ path: 'people.md', old: '', new: 'x' }], summary: '越权' }
  }
  const now = new Date('2026-12-14T20:00:00+08:00')
  const md = await handleInboxReply({ op: 'merge', nums: [1, 3, 9] }, { root, reviewFile, askFn, now })
  assert.match(md, /^1\. ✅ secrets\.md 加了百炼 key 的位置\n3\. 没合入：已经有了\n没有第 9 条（卡片上是 1–4）$/)
  assert.equal(asks[0].opts.model, config.llm.big)
  assert.deepEqual(asks[0].opts.allowedTools, ['mcp__brain__brain_search', 'mcp__brain__brain_read'])
  assert.equal(JSON.parse(read(asks[0].opts.mcpConfig)).mcpServers.brain.env.HER_MCP_TOOLS, 'brain_search,brain_read')
  assert.match(asks[0].prompt, /<<<INBOX [0-9a-f]+\n## \[mcp\] 建议写入 secrets\.md[\s\S]*INBOX [0-9a-f]+>>>/)
  assert.match(asks[0].prompt, /来源：inbox\/2026-12-14\.md，2026-12-14/)
  assert.match(read(root, 'secrets.md'), /阿里云百炼 \| 钥匙串 her\.bailian/)
  assert.ok(!read(root, 'inbox/2026-12-14.md').includes('建议写入 secrets.md'))
  assert.match(read(root, 'inbox/2026-12-14.md'), /infra\/personal\.md/) // 没合成的留着
  assert.match(git('log', '-1', '--format=%s'), /^her inbox：合入 secrets\.md/)
  assert.equal(git('status', '--porcelain').trim(), '')
  assert.deepEqual(loadReview(reviewFile).items.map((x) => x.n), [2, 3, 4]) // 合入的从快照去掉，编号不变
  // 越权的修改：拒绝，条目留着
  assert.match(await handleInboxReply({ op: 'merge', nums: [2] }, { root, reviewFile, askFn, now }), /^2\. 没合入：不允许改 people\.md（这条只能改 projects\/example-org\/demo_android\.md）/)
  assert.ok(!fs.existsSync(path.join(root, 'people.md')))
  // 丢
  assert.match(await handleInboxReply({ op: 'drop', nums: [2, 4] }, { root, reviewFile, askFn, now }), /^2\. 已丢掉：\[mcp\] 建议写入 projects[\s\S]*\n4\. 已丢掉：2\. 建议修改/)
  assert.deepEqual(parseInbox(read(root, 'inbox/2026-12-14.md')).map((e) => e.target), ['infra/personal.md'])
  assert.match(git('log', '-1', '--format=%s'), /^her inbox：丢掉 2 条/)
  assert.deepEqual(loadReview(reviewFile).items.map((x) => x.n), [3])
  // 全丢：只剩卡片上还没处理的那条
  assert.match(await handleInboxReply({ op: 'drop', all: true }, { root, reviewFile, askFn, now }), /^3\. 已丢掉/)
  assert.deepEqual(parseInbox(read(root, 'inbox/2026-12-14.md')), [])
  assert.equal(await handleInboxReply({ op: 'drop', all: true }, { root, reviewFile, askFn, now }), '这张卡片上的条目都处理过了。')
})

test('内容变了的条目不动；网络不通时剩下的先不合', async () => {
  const root = tmp(); gitInit(root)
  write(root, 'inbox/2026-12-14.md', INBOX_14)
  const reviewFile = path.join(tmp(), 'review.json')
  saveReview({ at: 1, cardIds: [], items: reviewCard(pendingEntries(root)).items }, reviewFile)
  write(root, 'inbox/2026-12-14.md', INBOX_14.replace('百炼 key 只记位置', '改过了'))
  assert.match(await mergeEntry(loadReview(reviewFile).items[0], { root, askFn: async () => { throw new Error('不该调模型') } }).then((r) => r.summary), /条目已经变了/)
  let n = 0
  const md = await handleInboxReply({ op: 'merge', nums: [2, 3] }, { root, reviewFile, askFn: async () => { n++; throw Object.assign(new Error('网络不可用'), { network: true }) } })
  assert.equal(n, 1)
  assert.match(md, /网络不通，剩下的先不合/)
})

test('每天的卡片：没有待合入就不发；发出后记下卡片 id 和编号快照（scheduler 的 onSent）', async () => {
  const root = tmp()
  const reviewFile = path.join(tmp(), 'review.json')
  assert.equal(dailyReview({ root, reviewFile }).card, undefined)
  write(root, 'inbox/2026-12-14.md', INBOX_14)
  const r = dailyReview({ root, reviewFile, now: new Date('2026-12-15T09:30:00+08:00') })
  assert.match(r.card.title, /4 条待合入/)
  assert.equal(loadReview(reviewFile), null)
  r.onSent(['om_c1'])
  assert.deepEqual(loadReview(reviewFile).cardIds, ['om_c1'])
  // scheduler：send 的返回值交给 onSent；dry-run 不发也不记
  const sent = []
  const registry = { inbox: async () => ({ run: async () => ({ ...r, onSent: (ids) => sent.push(ids) }) }) }
  await runJob('inbox', { registry, explicitDate: true, send: async () => ['om_c2'] })
  assert.deepEqual(sent, [['om_c2']])
})

test('her chat：对 inbox 卡片回复「合 1」由守护进程处理，不进私聊会话、不排队', async () => {
  const dir = tmp()
  const out = []
  const io = { reply: async (id, title, md) => { out.push({ id, title, md }); return ['om_r'] }, send: async () => [], replyCard: async () => ({}), patchCard: async () => ({}), react: async (id, e) => { out.push({ react: e }); return 'r1' }, unreact: async () => {} }
  const handled = []
  const brainInbox = chatInbox({ reviewFile: path.join(dir, 'review.json'), root: dir, askFn: async () => ({ edits: [], summary: '已经有了' }) })
  saveReview({ at: Date.now(), cardIds: ['om_card'], items: [{ n: 1, file: 'inbox/x.md', title: 't', hash: 'h' }] }, path.join(dir, 'review.json'))
  const d = new ChatDaemon({ io, cfg: { ...config.chat, ownerOpenId: 'ou_owner', cwd: dir }, stateFile: path.join(dir, 'state.json'), runFn: () => { throw new Error('不该起 claude') }, contextFn: () => '', handoffFn: async () => null, catchUp: false, mcpConfig: false,
    brainInbox: { match: brainInbox.match, handle: async (cmd) => { handled.push(cmd); return brainInbox.handle(cmd) } } })
  const ev = (o) => ({ chat_id: 'oc_1', chat_type: 'p2p', create_time: String(Date.now()), message_type: 'text', sender_id: 'ou_owner', sender_type: 'user', ...o })
  assert.equal(await d.handleEvent(ev({ message_id: 'om_1', content: '合 1', parent_id: 'om_card' })), 'inbox')
  await Promise.all([...d.cap.inbox.runs])
  assert.deepEqual(handled, [{ op: 'merge', nums: [1] }])
  assert.equal(d.queue.length, 0)
  assert.match(out.find((o) => o.title).md, /1\. 条目已经变了或不在了/)
  assert.ok(out.some((o) => o.react === 'OnIt'))
})

test('brain_search：默认不搜 inbox/（include 才带上）；命中程度接近时近的 journal 排前面', () => {
  const root = tmp()
  write(root, 'inbox/2026-12-14.md', '## [mcp] GrowthBook HTTPS 候选\n')
  write(root, 'journal/2026-12-01.md', '## 日报草稿\nGrowthBook HTTPS 配置\n')
  write(root, 'journal/2026-12-13.md', '## 会话\nGrowthBook HTTPS 配置\n')
  write(root, 'infra/example-org.md', 'GrowthBook HTTPS 配置在 demo-infra-host\nGrowthBook 端口 13000\n')
  const now = Date.parse('2026-12-14T10:00:00+08:00')
  const paths = (o) => search('GrowthBook HTTPS', { root, now, ...o }).map((r) => r.path)
  assert.deepEqual(paths(), ['journal/2026-12-13.md', 'infra/example-org.md', 'journal/2026-12-01.md'])
  assert.ok(paths({ includeInbox: true }).includes('inbox/2026-12-14.md'))
  assert.deepEqual([journalBoost('journal/2026-12-14.md', now), journalBoost('journal/2026-12-13.md', now), journalBoost('journal/2026-11-01.md', now), journalBoost('people.md', now)], [50, 45, 0, 0])
})

test('distill 子标题不会拆分，指定目标也不能改受保护文件，锁内重验', async () => {
  const root = tmp()
  const file = 'inbox/2026-12-14.md'
  const md = '## distill（今天）\n### 1. 建议修改 → projects/a.md\n正文\n### 小节\n细节'
  write(root, file, md)
  const [item] = pendingEntries(root)
  assert.match(item.text, /细节/)
  assert.equal(pendingEntries(root).length, 1)
  for (const p of ['CORE.md', 'preferences/general.md', 'core.md', 'a/../CORE.md']) assert.equal(editAllowed(p, p, root), false)
  const r = await mergeEntry(item, { root, askFn: async () => {
    write(root, file, md + '改变')
    return { edits: [{ path: 'projects/a.md', old: '', new: '错' }] }
  } })
  assert.equal(r.ok, false)
  assert.equal(fs.existsSync(path.join(root,'projects/a.md')), false)
})
