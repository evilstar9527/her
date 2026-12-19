import '../scripts/test-env.mjs' // 必须第一个：隔离 HER_HOME / HER_BRAIN
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dueJobs as dueRaw, missedDate } from '../src/infrastructure/scheduler/scheduler.mjs'
import * as repoDigest from '../src/tasks/scheduled/repo-digest.mjs'
import * as todo from '../src/tasks/scheduled/todo.mjs'
import * as daily from '../src/tasks/scheduled/daily-report.mjs'

const jobs = {
  'repo-digest': { at: '09:00', weekends: false },
  todo: { at: '09:30', weekends: false },
  'daily-report': { at: '18:30', weekends: false, catchUp: true },
  distill: { at: '22:00', weekends: true },
}
const at = (s) => new Date(s) // 带 +08:00
const dueJobs = (...a) => dueRaw(...a).map((j) => (j.catchUp ? `${j.name}@${j.date}` : j.name))
const empty = () => ({ jobs: {} })

test('没到点不跑，到点后按时间顺序补跑', () => {
  assert.deepEqual(dueJobs(at('2026-12-11T08:59:00+08:00'), empty(), jobs), [])
  assert.deepEqual(dueJobs(at('2026-12-11T09:00:00+08:00'), empty(), jobs), ['repo-digest'])
  assert.deepEqual(dueJobs(at('2026-12-11T23:10:00+08:00'), empty(), jobs), ['repo-digest', 'todo', 'daily-report', 'distill'])
})

test('今天已成功的不再跑', () => {
  const st = { jobs: { 'repo-digest': { lastSuccessDate: '2026-12-11' }, todo: { lastSuccessDate: '2026-12-10' } } }
  assert.deepEqual(dueJobs(at('2026-12-11T10:00:00+08:00'), st, jobs), ['todo'])
})

test('周末跳过 weekends=false 的任务', () => {
  assert.deepEqual(dueJobs(at('2026-12-13T23:00:00+08:00'), empty(), jobs), ['distill'])
})

test('失败后按退避重试、48 小时放弃；换一天的运行不受影响', () => {
  const t = Date.parse('2026-12-11T10:00:00+08:00')
  const st = { jobs: { todo: { attempts: { date: '2026-12-11', since: t - 20 * 60000, count: 1, lastAt: t - 20 * 60000 } } } }
  assert.deepEqual(dueJobs(at('2026-12-11T10:00:00+08:00'), st, jobs), ['repo-digest']) // 退避 25 分钟
  assert.deepEqual(dueJobs(at('2026-12-11T10:05:00+08:00'), st, jobs), ['repo-digest', 'todo'])
  assert.deepEqual(dueJobs(at('2026-12-14T10:00:00+08:00'), st, jobs), ['repo-digest', 'todo'])
  const gaveUp = { jobs: { todo: { attempts: { date: '2026-12-11', since: t - 47 * 3600000, count: 9, lastAt: t - 3600000 } } } }
  assert.ok(!dueJobs(at('2026-12-11T23:00:00+08:00'), gaveUp, jobs).includes('todo'))
  const legacy = { jobs: { todo: { attempts: { date: '2026-12-11', count: 3 } } } } // 旧格式（只有次数）：照常重试
  assert.ok(dueJobs(at('2026-12-11T10:00:00+08:00'), legacy, jobs).includes('todo'))
})

test('repo-digest 时间窗：默认昨天整天；有水位线时从水位线起（周一覆盖周末）；最多 7 天', () => {
  let w = repoDigest.window({ date: '2026-12-11', jobState: {} })
  assert.equal(w.from.toISOString(), '2026-12-09T16:00:00.000Z')
  assert.equal(w.to.toISOString(), '2026-12-10T16:00:00.000Z')
  w = repoDigest.window({ date: '2026-12-14', jobState: { watermark: '2026-12-11T00:00:00+08:00' } })
  assert.equal(w.from.toISOString(), '2026-12-10T16:00:00.000Z') // 周五 00:00
  assert.equal(w.to.toISOString(), '2026-12-13T16:00:00.000Z') // 周一 00:00
  w = repoDigest.window({ date: '2026-12-30', jobState: { watermark: '2026-11-01T00:00:00+08:00' } })
  assert.equal(w.from.toISOString(), '2026-12-22T16:00:00.000Z')
  w = repoDigest.window({ date: '2026-12-11', explicitDate: true, jobState: {} })
  assert.equal(w.from.toISOString(), '2026-12-10T16:00:00.000Z')
})

test('todo 时间窗：水位线 → 现在；无水位线则 24h；--date 为当天整天', () => {
  const now = at('2026-12-14T09:30:00+08:00')
  assert.equal(todo.window({ now, jobState: { watermark: '2026-12-11T09:31:00+08:00' } }).from.toISOString(), '2026-12-11T01:31:00.000Z')
  assert.equal(todo.window({ now, jobState: {} }).from.toISOString(), '2026-12-13T01:30:00.000Z')
  const w = todo.window({ now, date: '2026-12-11', explicitDate: true })
  assert.equal(w.to.toISOString(), '2026-12-11T16:00:00.000Z')
})

test('daily-report 时间窗：水位线 → min(那天 24:00, 现在)；无水位线从当天 00:00；--date 整天；最多回看 7 天', () => {
  let w = daily.window({ date: '2026-12-11', now: at('2026-12-11T18:30:00+08:00'), jobState: {} })
  assert.equal(w.from.toISOString(), '2026-12-10T16:00:00.000Z')
  assert.equal(w.to.toISOString(), '2026-12-11T10:30:00.000Z')
  // 周一：从周五 18:30 的水位线起，覆盖周五晚上和周末
  w = daily.window({ date: '2026-12-14', now: at('2026-12-14T18:30:00+08:00'), jobState: { watermark: '2026-12-11T18:30:00+08:00' } })
  assert.equal(w.from.toISOString(), '2026-12-11T10:30:00.000Z')
  assert.equal(w.to.toISOString(), '2026-12-14T10:30:00.000Z')
  // 补跑周五（周一早上运行）：截到周五 24:00
  w = daily.window({ date: '2026-12-11', catchUp: true, now: at('2026-12-14T09:00:00+08:00'), jobState: { watermark: '2026-12-10T18:30:00+08:00' } })
  assert.equal(w.from.toISOString(), '2026-12-10T10:30:00.000Z')
  assert.equal(w.to.toISOString(), '2026-12-11T16:00:00.000Z')
  w = daily.window({ date: '2026-12-30', now: at('2026-12-30T18:30:00+08:00'), jobState: { watermark: '2026-11-01T00:00:00+08:00' } })
  assert.equal(w.from.toISOString(), '2026-12-22T16:00:00.000Z')
  w = daily.window({ date: '2026-12-11', explicitDate: true, now: at('2026-12-13T10:00:00+08:00'), jobState: { watermark: '2026-12-12T18:30:00+08:00' } })
  assert.equal(w.from.toISOString(), '2026-12-10T16:00:00.000Z')
  assert.equal(w.to.toISOString(), '2026-12-11T16:00:00.000Z')
})

test('补跑：周五傍晚合盖、周一早上打开 → 先补周五日报，18:30 再跑周一的', () => {
  const st = { jobs: { 'daily-report': { lastSuccessDate: '2026-12-10' }, 'repo-digest': { lastSuccessDate: '2026-12-11' }, todo: { lastSuccessDate: '2026-12-11' } } }
  assert.deepEqual(dueJobs(at('2026-12-14T09:00:00+08:00'), st, jobs), ['daily-report@2026-12-11', 'repo-digest'])
  assert.deepEqual(dueJobs(at('2026-12-14T18:40:00+08:00'), { jobs: { 'daily-report': { lastSuccessDate: '2026-12-11' } } }, jobs).filter((j) => j.startsWith('daily')), ['daily-report'])
  // 周六早上醒来也会补周五
  assert.deepEqual(dueJobs(at('2026-12-12T10:00:00+08:00'), st, jobs).filter((j) => j.startsWith('daily')), ['daily-report@2026-12-11'])
  // 正常情况（昨天跑过）不补；从没成功过不补；超过 7 天不补
  assert.equal(missedDate(jobs['daily-report'], '2026-12-10', '2026-12-11'), null)
  assert.equal(missedDate(jobs['daily-report'], undefined, '2026-12-11'), null)
  assert.equal(missedDate(jobs['daily-report'], '2026-11-01', '2026-12-11'), '2026-12-10')
  assert.equal(missedDate(jobs.todo, '2026-12-01', '2026-12-11'), null) // 没开 catchUp
  // 补跑失败在退避中：不补（失败按补跑的日期记）
  const t = Date.parse('2026-12-14T09:00:00+08:00')
  const st3 = { jobs: { 'daily-report': { lastSuccessDate: '2026-12-10', attempts: { date: '2026-12-11', since: t, count: 1, lastAt: t } } } }
  assert.ok(!dueJobs(at('2026-12-14T09:10:00+08:00'), st3, jobs).some((j) => j.startsWith('daily')))
  assert.ok(dueJobs(at('2026-12-14T09:30:00+08:00'), st3, jobs).includes('daily-report@2026-12-11'))
})

test('dueJobs 返回固定的任务日期（tick 跨午夜也按开始时的日期）', () => {
  const d = dueRaw(at('2026-12-11T23:55:00+08:00'), empty(), jobs)
  assert.ok(d.every((j) => j.date === '2026-12-11' && j.catchUp === false))
})

test('linkifyPRs：repo#N / repo #N / 唯一可判定的 PR #N 换成完整链接，已有链接不动，幂等', () => {
  const known = [{ repo: 'demo_android', number: 182 }, { repo: 'demo_backend', number: 817 }, { repo: 'demo_chat', number: 5 }, { repo: 'demo_ios', number: 5 }]
  const md = '跟进 demo-i18n #172；确认 PR #182 状态；[demo_backend#817](https://github.com/Example-Org/demo_backend/pull/817)；demo_backend#871 (https://github.com/Example-Org/demo_backend/pull/871)；PR #5 有歧义；PR #999；issue #3；后端（#817）'
  const out = daily.linkifyPRs(md, known)
  assert.match(out, /demo-i18n#172（https:\/\/github\.com\/Example-Org\/demo-i18n\/pull\/172）/)
  assert.match(out, /demo_android#182（https:\/\/github\.com\/Example-Org\/demo_android\/pull\/182）/)
  assert.match(out, /\[demo_backend#817\]\(https/)
  assert.match(out, /demo_backend#871 \(https/)
  assert.match(out, /PR #5 有歧义；PR #999；issue #3/)
  assert.match(out, /后端（demo_backend#817（https:\/\/github\.com\/Example-Org\/demo_backend\/pull\/817））/)
  assert.equal(daily.linkifyPRs(out, known), out)
})
