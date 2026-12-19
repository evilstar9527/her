import '../scripts/test-env.mjs' // 必须第一个：隔离 HER_HOME / HER_BRAIN
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { directCommits, touchesMine, riskFlags, normalizePR, attentionCandidates, isIgnoredFile } from '../src/tools/work/github.mjs'

test('directCommits 去掉属于合入 PR 的提交，只留直推', () => {
  const prs = [{ repo: 'r', number: 860, mergeCommit: 'sha-merge' }]
  const commits = [
    { sha: 'sha-merge', headline: 'whatever', prNumbers: [] },
    { sha: 's1', headline: 'fix(migrate): 告警只在生产发送 (#860)', prNumbers: [] },
    { sha: 's2', headline: 'Merge pull request #859 from Example-Org/fix', prNumbers: [] },
    { sha: 's3', headline: 'feat: 分支上的提交', prNumbers: [861] },
    { sha: 's4', headline: 'hotfix: 直接推 main', prNumbers: [] },
    { sha: 's5', headline: 'docs: 引用 #12 但不是 squash 标题', prNumbers: [] },
  ]
  assert.deepEqual(directCommits(commits, prs).map((c) => c.sha), ['s4', 's5'])
})

test('touchesMine：同文件算 same，同目录只算 near；公共/生成文件不算', () => {
  const mine = new Map([['demo_backend', new Set(['demo_backend/api/feed.py', 'README.md', 'docs/schema/schema.sql', 'tests/test_budget.txt'])]])
  const pr = { repo: 'demo_backend', files: ['demo_backend/api/feed.py', 'demo_backend/api/other.py', 'demo_backend/db/x.py', 'docs/a.md', 'docs/schema/schema.sql', 'tests/test_budget.txt', 'docs/schema/other.sql'] }
  assert.deepEqual(touchesMine(pr, mine), { same: ['demo_backend/api/feed.py'], near: ['demo_backend/api/other.py'] })
  assert.deepEqual(touchesMine({ ...pr, repo: 'demo_chat' }, mine), { same: [], near: [] })
  assert.ok(isIgnoredFile('docs/products/demo/openapi/app_v1.json'))
  assert.ok(!isIgnoredFile('demo_backend/db/migrations/x.py'))
})

test('attentionCandidates：排除我自己的 PR，按精确重合数排序，只同目录不触发，取前 N 个', () => {
  const mine = new Map([['r', new Set(['a/1.py', 'a/2.py', 'a/3.py', 'docs/schema/schema.sql'])]])
  const pr = (number, files, author = 'x') => ({ repo: 'r', number, files, author, additions: 1, deletions: 1 })
  const prs = [
    pr(1, ['a/1.py']),
    pr(2, ['a/1.py', 'a/2.py', 'a/3.py']),
    pr(3, ['a/9.py']), // 只同目录
    pr(4, ['docs/schema/schema.sql', 'docs/products/demo/openapi/app_v1.json']), // 只碰公共文件
    pr(5, ['demo_backend/db/migrations/0042.py']), // 只有风险
    pr(6, ['a/1.py', 'a/2.py', 'a/3.py'], 'me'),
  ]
  const c = attentionCandidates(prs, mine, { me: 'me', max: 5 })
  assert.deepEqual(c.map((a) => a.p.number), [2, 1, 5])
  assert.equal(attentionCandidates(prs, mine, { me: 'me', max: 1 }).length, 1)
})

test('riskFlags 识别 migration / CI / 配置 / 公共接口 / 依赖', () => {
  const f = (files) => riskFlags({ files })
  assert.deepEqual(f(['demo_backend/migrations/0042_add.py']), ['migration/表结构'])
  assert.deepEqual(f(['docs/schema/schema.sql']), []) // 公共的 schema 导出文件不算
  assert.deepEqual(f(['db/schema/0001_init.sql']), ['migration/表结构', '公共接口'])
  assert.deepEqual(f(['.github/workflows/ci.yml']), ['CI'])
  assert.deepEqual(f(['env/common.env.example']), ['配置/部署'])
  assert.deepEqual(f(['docker-compose.prod.yml']), ['配置/部署'])
  assert.deepEqual(f(['openapi/admin_v1.json']), []) // 生成的 openapi json 不算
  assert.deepEqual(f(['demo_backend/api/admin/x.py']), ['公共接口'])
  assert.deepEqual(f(['package.json']), ['依赖'])
  assert.deepEqual(f(['src/components/Button.tsx', 'README.md']), [])
})

test('normalizePR 抽取字段、去掉 HTML 注释', () => {
  const p = normalizePR({ number: 1, title: 't', url: 'u', body: '<!-- tmpl -->正文', repository: { name: 'r' }, author: { login: 'a' }, additions: 1, deletions: 2, changedFiles: 1,
    files: { nodes: [{ path: 'x' }] }, reviews: { nodes: [{ author: { login: 'b' }, state: 'APPROVED', submittedAt: 'z' }] }, mergeCommit: { oid: 'm' } })
  assert.equal(p.body, '正文')
  assert.deepEqual(p.files, ['x'])
  assert.deepEqual(p.reviewers, ['b'])
  assert.equal(p.mergeCommit, 'm')
})
