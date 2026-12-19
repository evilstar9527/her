import '../scripts/test-env.mjs' // 必须第一个：隔离 HER_HOME / HER_BRAIN
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { localDate, localHM, isoLocal, dayStart, addDays, weekday, isWeekend, parseLocalStamp, redact, registerSecret, containsSecret, isRandomToken, clip, mapLimit, chunk } from '../src/infrastructure/util.mjs'
import { deepMerge } from '../src/infrastructure/config.mjs'

test('本地日期/时间按 +08:00 计算', () => {
  const d = new Date('2026-12-12T16:30:00Z') // 本地 12-13 00:30
  assert.equal(localDate(d), '2026-12-13')
  assert.equal(localHM(d), '00:30')
  assert.equal(isoLocal(d), '2026-12-13T00:30:00+08:00')
  assert.equal(dayStart('2026-12-13').toISOString(), '2026-12-12T16:00:00.000Z')
})

test('addDays 跨月跨年、weekday', () => {
  assert.equal(addDays('2026-12-31', 1), '2027-01-01')
  assert.equal(addDays('2026-03-01', -1), '2026-02-28')
  assert.equal(weekday('2026-12-11'), 5) // 周五
  assert.equal(isWeekend('2026-12-13'), true)
  assert.equal(isWeekend('2026-12-14'), false)
})

test('飞书 create_time 解析为本地时间', () => {
  assert.equal(parseLocalStamp('2026-12-11 14:57').toISOString(), '2026-12-11T06:57:00.000Z')
})

test('redact 去掉登记过的秘密和常见 token 形态', () => {
  const registered = globalThis.crypto.randomUUID(), bearer = 't-' + 'g'.repeat(30)
  const pat = 'ghp_' + 'a'.repeat(32), secret = globalThis.crypto.randomUUID()
  registerSecret(registered)
  const s = redact(`secret=${registered} Bearer ${bearer} ${pat} {"app_secret":"${secret}"}`)
  for (const value of [registered, bearer, pat, secret]) assert.ok(!s.includes(value))
  assert.ok(s.includes('Bearer [密钥已隐去]'))
})

test('redact 覆盖常见密钥写法', () => {
  const leaks = [
    ['key tbk_FAKE' + 'x'.repeat(18) + ' end', 'tbk_FAKE'],
    ['github_pat_11' + 'x'.repeat(28), 'github_pat_11'],
    ['AKIA' + 'A'.repeat(16), 'AKIA' + 'A'.repeat(16)],
    ['aws wJalrXUtnFEMI' + 'AbC9xY1mP0qR8zK2sT7nV6uH3', 'wJalrXUtnFEMI'],
    [`${[{alg:'none'},{sub:'demo'}].map(v=>Buffer.from(JSON.stringify(v)).toString('base64url')).join('.')}.abcdefghijk`, 'eyJhbGci'],
    ['密码 Abc123xyz!', 'Abc123xyz'],
    ['数据库密码是 Abc123!@#xyz', 'Abc123'],
    ['secret： Demo7fK2' + 'pQ9rUx3Va8BwZy4Ns1', 'Demo7fK2'],
    ['appid:cli_example secret:Demo7fK2' + 'pQ9rUx3Va8BwZy4Ns1', 'Demo7fK2'],
    ['xoxb-1234567890-abcdefghij', 'xoxb-1234'],
    ['-----BEGIN RSA PRIVATE KEY-----\nMIIEabc\n-----END RSA PRIVATE KEY-----', 'MIIEabc'],
    ['随手贴一个 K3QZabcDEF1234ghijKLmn5678opqrSTuv 给你', 'K3QZabcDEF'],
  ]
  for (const [s, bad] of leaks) { assert.ok(!redact(s).includes(bad), `${s} → ${redact(s)}`); assert.ok(containsSecret(s), s) }
  const keep = [
    '密码重置流程要改一下', 'token expired, please re-login', 'primary key: user_id',
    'https://applink.feishu.cn/client/chat/open?openChatId=oc_00000000000000000000000000000012&position=12',
    '[om_x100b5c3a9e8fABCdef1234567890abcd] DemoBackendV2MigrationHandler2026Final',
    'https://github.com/Example-Org/demo_backend/commit/0123456789abcdef0123456789abcdef01234567',
    '/Users/demo/.claude/projects/-Users-demo/5a7aebad-1234-4567-89ab-0123456789ab.jsonl',
    'test_user_profile_update_returns_200_ok', 'testSubscriptionRenewalFlowWith3DSecure',
  ]
  for (const s of keep) assert.equal(redact(s), s)
  assert.ok(isRandomToken('Demo7fK2' + 'pQ9rUx3Va8BwZy4Ns1'))
  assert.ok(!isRandomToken('DemoBackendV2MigrationHandler2026Final'))
})

test('clip / chunk / mapLimit', async () => {
  assert.equal(clip('abcdef', 3), 'abc…')
  assert.equal(clip('ab', 3), 'ab')
  assert.deepEqual(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]])
  let running = 0, peak = 0
  const out = await mapLimit([1, 2, 3, 4, 5, 6], 2, async (x) => { running++; peak = Math.max(peak, running); await new Promise((r) => setTimeout(r, 5)); running--; return x * 2 })
  assert.deepEqual(out, [2, 4, 6, 8, 10, 12])
  assert.equal(peak, 2)
})

test('deepMerge 覆盖嵌套字段、保留其余默认值', () => {
  const m = deepMerge({ a: { x: 1, y: 2 }, b: [1] }, { a: { y: 3 }, b: [2] })
  assert.deepEqual(m, { a: { x: 1, y: 3 }, b: [2] })
})

test('redact：阿里云 AK、legacyapp-mcp key、"xx secret/key 是 <随机串>"', () => {
  const value = 'aZ1' + globalThis.crypto.randomUUID().replaceAll('-', '')
  for (const s of ['LTAI' + value.slice(0,20), 'sk_mt_' + value.slice(3), '飞书 app secret 是 ' + value, 'legacyapp key 是 ' + value, 'api_key 为 ' + value]) assert.ok(containsSecret(s), s)
  for (const s of ['secret 是什么', 'key 是 cache_key', 'https://xxx.feishu.cn/wiki/AbCdEf123456GhIjK', '以后回复我都用英文']) assert.ok(!containsSecret(s), s)
})

test('proc：findOnPath / withoutEnv / deadline 按墙钟到期', async () => {
  const { findOnPath, withoutEnv, deadline, OUTER_SESSION_ENV } = await import('../src/infrastructure/proc.mjs')
  assert.equal(findOnPath('node', path.dirname(process.execPath)), path.join(path.dirname(process.execPath), 'node'))
  assert.equal(findOnPath('surely-not-a-binary-xyz', '/bin:/usr/bin'), null)
  assert.deepEqual(withoutEnv({ A: '1', CLAUDECODE: '1', AI_AGENT: 'x', B: '2' }, new RegExp(`^(${OUTER_SESSION_ENV})$`), /^B$/), { A: '1' })
  let wall = 0, fired = 0
  const d = deadline(10000, () => fired++, { clock: () => wall, watchMs: 10 })
  wall = 20000 // 睡眠醒来：单调时钟没走，墙钟已过
  await new Promise((r) => setTimeout(r, 40))
  d.clear()
  assert.ok(fired >= 1)
  assert.equal(d.elapsed(), 20000)
})
