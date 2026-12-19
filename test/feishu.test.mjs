import '../scripts/test-env.mjs' // 必须第一个：隔离 HER_HOME / HER_BRAIN
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isSensitive, cleanText, normalize, classify, mergeById, repliedAfter, searchWindow, fetchAllAccounts } from '../src/tools/feishu/history.mjs'
import { splitMarkdown, cardsFor, buildCard, isAuthError, LarkAuthError, cardUuid } from '../src/tools/feishu/feishu.mjs'
import { config } from '../src/infrastructure/config.mjs'

const ME = config.feishu.userOpenId
const raw = (o) => ({ chat_id: 'oc_1', content: 'hi', create_time: '2026-12-11 10:00', message_id: 'om_x', msg_type: 'text', message_app_link: 'https://applink/x', sender: { id: 'ou_other', name: '小何', sender_type: 'user' }, ...o })

test('验证码/登录码识别', () => {
  assert.ok(isSensitive('<card title="Cloudflare Access login code for bytebase">Your login code: 123456'))
  assert.ok(isSensitive('您的验证码是 384756'))
  assert.ok(isSensitive('Your verification code is 1234'))
  assert.ok(!isSensitive('AWS Budgets: Account has a budget exceeding your alert threshold'))
  assert.ok(!isSensitive('这个具体该怎么做 有没有正反例'))
  for (const s of ['Your sign-in code is 482913', 'Your Feishu sign in code: 482913', '482913 is your confirmation code', 'Your 2FA code: 482913',
    'Your authentication code is 482913', '安全码：482913', '确认码 482913', '授权码 482913', '您的认证码为482913', 'GitHub launch code 482913', 'Your code is 482913']) {
    assert.ok(isSensitive(s), s)
  }
  for (const s of ['code review for #1234 please', '看下代码 1234 行', 'demo_backend #872 需要你 review', '这个 PR 的 code 改了 1500 行']) assert.ok(!isSensitive(s), s)
})

test('normalize：文本脱敏；机器人消息不分类型只留开头', () => {
  const pw = normalize(raw({ content: '数据库密码是 Abc123!@#xyz，token 给你：ghp_a' + 'x'.repeat(27) + '，Tool adapter 只读 key tbk_FAKE' + 'x'.repeat(16) }), 'p2p')
  assert.ok(!/Abc123|ghp_a|tbk_FA/.test(pw.text), pw.text)
  assert.equal(pw.sensitive, false) // 密钥脱敏后保留消息（用于"我已回复"判断），验证码才整条丢
  const bot = normalize(raw({ sender: { id: 'cli_x', name: '智能纪要助手', sender_type: 'app' }, msg_type: 'text', content: '会议纪要：' + '很长的正文'.repeat(100) }), 'p2p')
  assert.ok(bot.text.length <= 81)
})

test('cleanText：卡片只留标题，图片/文件占位，文本压成一行', () => {
  assert.equal(cleanText('<card title="AWS Budgets">\nbody body', 'interactive'), 'AWS Budgets')
  assert.equal(cleanText('<image key="x"/>', 'image'), '[图片]')
  assert.equal(cleanText('<file key="k" name="a.pdf"/>', 'file'), '[文件] a.pdf')
  assert.equal(cleanText('a\n\n b', 'text'), 'a b')
})

test('normalize + classify：剔除敏感、机器人归通知、@我和单聊进 asks、我发的进 mine、附父消息', () => {
  const msgs = mergeById([
    [normalize(raw({ message_id: 'om_at', content: '@用户 这个怎么做', mentions: [{ id: ME }], reply_to: 'om_parent' }), 'at')],
    [
      normalize(raw({ message_id: 'om_at', content: '@用户 这个怎么做', mentions: [{ id: ME }] }), 'p2p'),
      normalize(raw({ message_id: 'om_bot', sender: { id: 'cli_x', name: '邮箱助手', sender_type: 'app' }, msg_type: 'interactive', content: '<card title="AWS Budgets">' }), 'p2p'),
      normalize(raw({ message_id: 'om_code', sender: { id: 'cli_x', name: '邮箱助手', sender_type: 'app' }, msg_type: 'interactive', content: '<card title="Cloudflare Access login code">Your login code: 123456' }), 'p2p'),
      normalize(raw({ message_id: 'om_me', create_time: '2026-12-11 10:05', sender: { id: ME, name: '用户', sender_type: 'user' } }), 'p2p'),
    ],
  ])
  assert.equal(msgs.length, 4)
  assert.deepEqual([...msgs[0].via].sort(), ['at', 'p2p'])
  const parents = new Map([['om_parent', normalize(raw({ message_id: 'om_parent', content: '大家注意测试质量', sender: { id: ME, name: '用户', sender_type: 'user' } }), 'parent')]])
  const res = classify(msgs, parents)
  assert.equal(res.droppedSensitive, 1)
  assert.deepEqual(res.asks.map((m) => m.id), ['om_at'])
  assert.equal(res.asks[0].parent.sender, '我')
  assert.equal(res.asks[0].repliedByMe, true)
  assert.deepEqual(res.notices.map((m) => m.text), ['AWS Budgets'])
  assert.deepEqual(res.mine.map((m) => m.id), ['om_me'])
  assert.ok(!JSON.stringify(res).includes('123456'))
})

test('classify 丢掉本机器人自己发的卡片', () => {
  const own = normalize(raw({ message_id: 'om_own', sender: { id: config.feishu.appId, name: 'demo', sender_type: 'app' }, msg_type: 'interactive', content: '<card title="her：todo 失败">' }), 'p2p')
  const other = normalize(raw({ message_id: 'om_mail', sender: { id: 'cli_mail', name: '邮箱助手', sender_type: 'app' }, msg_type: 'interactive', content: '<card title="AWS Budgets">' }), 'p2p')
  assert.deepEqual(classify([own, other]).notices.map((m) => m.id), ['om_mail'])
})

test('searchWindow：has_more 时对半拆窗口，拆到 1 小时仍不全则标记截断', async () => {
  const calls = []
  const larkFn = async (args) => {
    const start = args[args.indexOf('--start') + 1]
    const end = args[args.indexOf('--end') + 1]
    calls.push([start, end])
    const long = Date.parse(end) - Date.parse(start) > 6 * 3600000
    return { data: { has_more: long, messages: [raw({ message_id: `om_${calls.length}` })] } }
  }
  const from = new Date('2026-12-11T00:00:00+08:00'), to = new Date('2026-12-12T00:00:00+08:00')
  const r = await searchWindow(from, to, ['--chat-type', 'p2p'], 'p2p', { larkFn })
  assert.equal(r.truncated, false)
  assert.equal(calls[0][0], '2026-12-11T00:00:00+08:00')
  assert.equal(calls[0][1], '2026-12-11T23:59:59+08:00')
  assert.ok(calls.length > 3)
  const always = async () => ({ data: { has_more: true, messages: [] } })
  assert.equal((await searchWindow(from, to, [], 'p2p', { larkFn: always })).truncated, true)
})

test('repliedAfter 只看同一会话里之后的我的消息', () => {
  const ask = { id: 'a', chatId: 'c1', time: '2026-12-11 10:00' }
  assert.equal(repliedAfter(ask, [{ id: 'm', chatId: 'c2', time: '2026-12-11 11:00' }]), false)
  assert.equal(repliedAfter(ask, [{ id: 'm', chatId: 'c1', time: '2026-12-11 09:00' }]), false)
  assert.equal(repliedAfter(ask, [{ id: 'm', chatId: 'c1', time: '2026-12-11 10:30' }]), true)
})

test('splitMarkdown：每段不超过上限、优先在标题处断开、超长单行截断', () => {
  const md = Array.from({ length: 50 }, (_, i) => `### 段 ${i}\n${'内容'.repeat(40)}`).join('\n')
  const parts = splitMarkdown(md, 2000)
  assert.ok(parts.length > 1)
  for (const p of parts) assert.ok(Buffer.byteLength(JSON.stringify(p)) <= 2002, `段落 ${Buffer.byteLength(p)} 字节`)
  assert.ok(parts.slice(1).every((p) => p.startsWith('### ')))
  assert.equal(parts.join('\n').split('### ').length, md.split('### ').length)
  const long = splitMarkdown('x'.repeat(5000), 1000)
  assert.equal(long.length, 1)
  assert.ok(Buffer.byteLength(long[0]) <= 1000 && long[0].endsWith('…'))
  assert.deepEqual(splitMarkdown(''), ['（空）'])
})

test('cardsFor：多段时标题带序号，卡片是 2.0 markdown 结构', () => {
  const cards = cardsFor('日报', 'a\n'.repeat(20000), 'green')
  assert.ok(cards.length > 1)
  assert.match(cards[0].header.title.content, /日报（1\/\d+）/)
  assert.equal(cards[0].schema, '2.0')
  assert.equal(cards[0].body.elements[0].tag, 'markdown')
  assert.ok(cards.every((c) => Buffer.byteLength(JSON.stringify(c)) < 30000))
  assert.equal(buildCard('t', 'x').header.template, 'blue')
  assert.ok(!JSON.stringify(cardsFor('t', 'secret: Demo7fK2' + 'pQ9rUx3Va8BwZy4Ns1')).includes('Demo7fK2'))
})

test('cardUuid：同内容同接收人稳定，≤50 字符', () => {
  const [c] = cardsFor('t', 'x')
  assert.equal(cardUuid(c, 'ou_1'), cardUuid(cardsFor('t', 'x')[0], 'ou_1'))
  assert.notEqual(cardUuid(c, 'ou_1'), cardUuid(cardsFor('t', 'y')[0], 'ou_1'))
  assert.ok(cardUuid(c, 'ou_1').length <= 50)
})

test('lark 鉴权错误识别', () => {
  assert.ok(isAuthError('user access token expired, please re-login'))
  assert.ok(isAuthError('{"code":99991677,"msg":"token expired"}'))
  assert.ok(!isAuthError('network timeout'))
  assert.equal(new LarkAuthError('x').code, 'LARK_AUTH')
  assert.match(new LarkAuthError('x').message, /lark-cli auth login/)
})

test('额外账号（studio）：--profile 传给 lark-cli，"我"按账号的 open_id 判断，消息带 org', async () => {
  const acct = { name: 'studio', profile: 'studio', me: 'ou_studio_me' }
  let seen
  const larkFn = async (args) => { seen = args; return { data: { has_more: false, messages: [raw({ sender: { id: 'ou_studio_me', name: '小林', sender_type: 'user' } }), raw({ message_id: 'om_y', mentions: [{ id: 'ou_studio_me' }] })] } } }
  const r = await searchWindow(new Date('2026-12-11T00:00:00+08:00'), new Date('2026-12-11T02:00:00+08:00'), ['--is-at-me'], 'at', { larkFn, acct })
  assert.deepEqual(seen.slice(0, 3), ['--profile', 'studio', 'im'])
  assert.equal(r.messages[0].isMe, true)
  assert.equal(r.messages[0].org, 'studio')
  assert.equal(r.messages[1].mentionsMe, true)
  const main = normalize(raw({ sender: { id: 'ou_studio_me', name: 'x', sender_type: 'user' } }), 'p2p')
  assert.equal(main.isMe, false)
  assert.equal(main.org, '')
})

test('fetchAllAccounts：合并主账号和额外账号；额外账号失败只记 failed', async () => {
  const mk = (id) => ({ asks: [{ id }], notices: [], mine: [], droppedSensitive: 1, truncated: false })
  const fetchFn = async (from, to, { acct } = {}) => {
    if (acct?.name === 'broken') throw new Error('need login')
    return mk(acct ? `om_${acct.name}` : 'om_main')
  }
  const r = await fetchAllAccounts(new Date(), new Date(), {}, { fetchFn, accounts: [{ name: 'studio' }, { name: 'broken' }] })
  assert.deepEqual(r.asks.map((a) => a.id), ['om_main', 'om_studio'])
  assert.equal(r.droppedSensitive, 2)
  assert.deepEqual(r.failed, ['broken'])
})
