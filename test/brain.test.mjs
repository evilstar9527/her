import '../scripts/test-env.mjs' // 必须第一个：隔离 HER_HOME / HER_BRAIN
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { safeResolve, replaceSection, demoteHeadings, terms, search, upsertJournal, appendInbox, upsertInbox, rubric, getSection, writeBrain, takeWrites, commitBrain } from '../src/memory/brain.mjs'
import { keywords, renderInbox, relatedExcerpt, inboxHeading, run as distillRun } from '../src/memory/distill.mjs'

const mk = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'her-brain-'))
  fs.mkdirSync(path.join(root, 'projects'))
  fs.writeFileSync(path.join(root, 'people.md'), '# 人物\n\n- 小何：后端，负责站内信\n- 小林：上级，日报写得好\n')
  fs.writeFileSync(path.join(root, 'projects', 'demo_backend.md'), '# demo_backend\n\n数据库连接池上限 20，RDS db.t4g.small。\nFeishu bot 叫 demo。\n')
  fs.writeFileSync(path.join(root, 'secrets.md'), '飞书机器人 secret 在钥匙串 local-assistant.feishu\n')
  return root
}

test('safeResolve 拒绝路径穿越和指向外部的软链接', () => {
  const root = mk()
  assert.equal(safeResolve(root, 'people.md'), path.join(root, 'people.md'))
  assert.equal(safeResolve(root, '~/brain/people.md'), path.join(root, 'people.md'))
  assert.throws(() => safeResolve(root, '../etc/passwd'), /不在 brain 内/)
  assert.throws(() => safeResolve(root, '/etc/passwd'), /不在 brain 内/)
  assert.throws(() => safeResolve(root, 'projects/../../x'), /不在 brain 内/)
  assert.throws(() => safeResolve(root, ''), /不能为空/)
  fs.symlinkSync('/etc', path.join(root, 'evil'))
  assert.throws(() => safeResolve(root, 'evil/hosts'), /软链接/)
  assert.throws(() => safeResolve(root, '.git/config'), /隐藏路径/)
  assert.throws(() => safeResolve(root, 'projects/../.git/HEAD'), /隐藏路径/)
  assert.throws(() => safeResolve(root, 'projects/.env'), /隐藏路径/)
})

test('replaceSection 替换已有段、追加新段、保留其他段', () => {
  const md = '# 2026-12-11\n\n## Todo\n\n旧\n\n## 日报草稿\n\n日报\n'
  const r = replaceSection(md, 'Todo', '新的\n\n### 子标题\n内容')
  assert.match(r, /## Todo\n\n新的\n\n### 子标题\n内容\n/)
  assert.doesNotMatch(r, /旧/)
  assert.match(r, /## 日报草稿\n\n日报/)
  const r2 = replaceSection(r, '代码库变化', 'x')
  assert.ok(r2.trimEnd().endsWith('## 代码库变化\n\nx'))
  assert.equal(replaceSection('', 'A', 'b'), '## A\n\nb\n')
  assert.equal(replaceSection(replaceSection(md, 'Todo', 'z'), 'Todo', 'z'), replaceSection(md, 'Todo', 'z')) // 幂等
})

test('demoteHeadings 把 #/## 降成 ###', () => {
  assert.equal(demoteHeadings('# a\n## b\n### c\n#nospace'), '### a\n### b\n### c\n#nospace')
})

test('upsertJournal / appendInbox / rubric 默认值', () => {
  const root = mk()
  upsertJournal('2026-12-11', 'Todo', '## P0\n- x', root)
  upsertJournal('2026-12-11', '日报草稿', 'y', root)
  upsertJournal('2026-12-11', 'Todo', '- z', root)
  const j = fs.readFileSync(path.join(root, 'journal/2026-12-11.md'), 'utf8')
  assert.match(j, /^# 2026-12-11/)
  assert.match(j, /## Todo\n\n- z/)
  assert.match(j, /## 日报草稿\n\ny/)
  appendInbox('2026-12-11', 'a', root)
  appendInbox('2026-12-11', 'b', root)
  assert.match(fs.readFileSync(path.join(root, 'inbox/2026-12-11.md'), 'utf8'), /a\n\nb\n$/)
  assert.equal(rubric('x.md', 'DEFAULT', { root }), 'DEFAULT')
  assert.ok(!fs.existsSync(path.join(root, 'rubric/x.md')))
  rubric('x.md', 'DEFAULT', { root, write: true })
  assert.equal(fs.readFileSync(path.join(root, 'rubric/x.md'), 'utf8'), 'DEFAULT\n')
})

test('terms：空白分词，中文长词拆二元组作弱匹配', () => {
  const t = terms('飞书机器人 Secret')
  assert.deepEqual(t.strong, ['飞书机器人', 'secret'])
  assert.ok(t.weak.includes('飞书') && t.weak.includes('机器'))
})

test('search：多关键词、中英文、按命中数排序、带上下文', () => {
  const root = mk()
  const r = search('连接池 RDS', { root })
  assert.equal(r[0].path, 'projects/demo_backend.md')
  assert.deepEqual(r[0].matchedTerms.sort(), ['rds', '连接池'].sort())
  assert.match(r[0].matches[0].text, /数据库连接池/)
  assert.equal(search('feishu', { root })[0].path, 'projects/demo_backend.md')
  assert.equal(search('飞书机器人', { root })[0].path, 'secrets.md')
  assert.equal(search('小何 站内信', { root })[0].path, 'people.md')
  assert.deepEqual(search('不存在的词汇xyz', { root }), [])
})

test('distill：关键词抽取、inbox 渲染、相关文件节选', () => {
  const k = keywords('---\nname: tb mcp 权限\ndescription: Bytebase 只读\n---\n# Tool adapter 坑', '/x/memory/tb-scope.md')
  assert.match(k, /tb/)
  assert.match(k, /Bytebase/)
  assert.match(k, /Tool/)
  assert.equal(renderInbox([]), '')
  const md = renderInbox([{ target: 'infra.md', action: '新增', content: '内容', reason: '原因', source: 'a.md' }])
  assert.match(md, /### 1\. 建议新增 → infra.md/)
  assert.equal(inboxHeading(new Date('2026-12-11T22:00:00+08:00')), 'distill（2026-12-11 22:00 起）')
  const big = '# A\n' + 'x\n'.repeat(4000) + '## B\n'
  const ex = relatedExcerpt({ path: 'big.md', matches: [{ line: 3, text: 'hit' }] }, () => big)
  assert.match(ex, /节选/)
  assert.match(ex, /## B/)
  assert.match(ex, /L3:\nhit/)
})

test('getSection 取出指定段', () => {
  const md = '# d\n\n## Todo\n\nA\n\n## 日报草稿\n\nB\n### 子\nC\n'
  assert.equal(getSection(md, '日报草稿'), 'B\n### 子\nC')
  assert.equal(getSection(md, '无'), '')
})

test('upsertInbox 按段替换：同一窗口重试不重复追加；appendInbox 仍追加', () => {
  const root = mk()
  upsertInbox('2026-12-11', 'distill（2026-12-10 22:00 起）', '### 1. x\n## 内容里的二级标题', root)
  upsertInbox('2026-12-11', 'distill（2026-12-10 22:00 起）', '### 1. x\n## 内容里的二级标题', root)
  appendInbox('2026-12-11', '## [mcp] y', root)
  const t = fs.readFileSync(path.join(root, 'inbox/2026-12-11.md'), 'utf8')
  assert.equal(t.split('## distill').length, 2)
  assert.match(t, /### 内容里的二级标题/)
  assert.match(t, /## \[mcp\] y\n$/)
})

test('写 brain 的闸门：密钥值替换成占位符，记录写过的文件', () => {
  const root = mk()
  takeWrites()
  const f = upsertJournal('2026-12-11', '日报草稿', '飞书 secret: Demo7fK2' + 'pQ9rUx3Va8BwZy4Ns1' + ' 和 github_pat_11' + 'x'.repeat(28), root)
  const t = fs.readFileSync(f, 'utf8')
  assert.ok(!t.includes('Demo7fK2' + 'pQ9rUx3Va8BwZy4Ns1') && !t.includes('github_pat_11'))
  writeBrain(path.join(root, 'todo.md'), '- [ ] tbk_FAKE' + 'x'.repeat(16))
  assert.ok(!fs.readFileSync(path.join(root, 'todo.md'), 'utf8').includes('tbk_FAKE'))
  assert.deepEqual(takeWrites().map((p) => path.relative(root, p)).sort(), ['journal/2026-12-11.md', 'todo.md'])
  assert.deepEqual(takeWrites(), [])
})

test('commitBrain 只提交 agent 写过的路径，不碰人工改动', async () => {
  const root = mk()
  const git = (...a) => execFileSync('git', ['-C', root, ...a], { encoding: 'utf8' })
  git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't')
  git('add', '-A'); git('commit', '-qm', 'init')
  fs.appendFileSync(path.join(root, 'people.md'), '- 人工改动\n')
  const j = upsertJournal('2026-12-11', 'Todo', '- a', root)
  assert.equal(await commitBrain([j, '/tmp/outside.md'], 'her todo 2026-12-11', root), true)
  assert.equal(git('log', '-1', '--format=%s').trim(), 'her todo 2026-12-11')
  assert.deepEqual(git('show', '--name-only', '--format=', 'HEAD').trim().split('\n'), ['journal/2026-12-11.md'])
  assert.match(git('status', '--short'), /M people\.md/)
  assert.equal(await commitBrain([j], 'again', root), false) // 没有变化不提交
  assert.equal(await commitBrain([j], 'x', mk()), false) // 不是 git 仓库
})

test('distill 端到端：记忆改动 → 检索 brain 相关文件（含大文件节选）→ 候选写 inbox 段', async () => {
  const brain = mk()
  fs.writeFileSync(path.join(brain, 'infra.md'), '# Infra\n\n## Bytebase\n只读账号\n' + 'x\n'.repeat(4000))
  const projects = fs.mkdtempSync(path.join(os.tmpdir(), 'her-proj-'))
  const mem = path.join(projects, '-Users-x-Example-Org-demo-backend', 'memory')
  fs.mkdirSync(mem, { recursive: true })
  fs.writeFileSync(path.join(mem, 'bytebase.md'), '---\nname: Bytebase 只读\n---\n# Bytebase\n密码 Abc123xyz! 在钥匙串\n')
  fs.mkdirSync(path.join(projects, '-Users-x-legacyapp', 'memory'), { recursive: true })
  fs.writeFileSync(path.join(projects, '-Users-x-legacyapp', 'memory', 'x.md'), '# 私事')
  // 不扫真实 ~/.codex/sessions、不写真实 handoffs.json、不调真实模型
  const noCodex = { codexRoot: fs.mkdtempSync(path.join(os.tmpdir(), 'her-codex-')), registry: path.join(projects, 'handoffs.json'), ask: async () => { throw new Error('不该调模型') } }
  let prompt = ''
  const askJSON = async (p) => { prompt = p; return [{ target: 'infra.md', action: '修改', content: '## Bytebase\n只读账号在钥匙串', reason: '新事实', source: 'bytebase.md' }] }
  const now = new Date(Date.now() + 1000)
  const res = await distillRun({ date: '2026-12-11', now, jobState: { lastSuccessAt: new Date(now - 3600000).toISOString() } }, { askJSON, projectsRoot: projects, brainRoot: brain, ...noCodex })
  assert.match(res.summary, /2 个记忆文件 → 1 条候选/) // brain 覆盖所有项目 + 个人事项：legacyapp 的记忆也扫描
  assert.match(prompt, /### infra\.md（\d+ 字符，节选）/)
  assert.ok(!prompt.includes('Abc123xyz!'))
  assert.ok(prompt.includes('私事'))
  assert.match(prompt, /preferences\/<topic>\.md/)
  assert.match(res.inbox.heading, /^distill（/)
  assert.match(res.inbox.body, /建议修改 → infra\.md/)
  const none = await distillRun({ date: '2026-12-11', now, jobState: { lastSuccessAt: now.toISOString() } }, { askJSON, projectsRoot: projects, brainRoot: brain, ...noCodex })
  assert.match(none.summary, /没有新的记忆改动/)
})
