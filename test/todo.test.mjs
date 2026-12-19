import '../scripts/test-env.mjs' // 必须第一个：隔离 HER_HOME / HER_BRAIN
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseTodoMd, openPrevious, mergeTodos, renderTodos, makeId, formatMaterial, splitNotices, renderNotices } from '../src/tasks/scheduled/todo.mjs'

const prev = [
  { id: 't-aaaa1111', priority: 'P1', title: '回复小周的拆仓建议', why: 'x', from: '小周', source_message_ids: ['om_1'], firstSeen: '2026-12-11' },
  { id: 't-bbbb2222', priority: 'P2', title: '看 AWS 成本异常', source_message_ids: ['om_2'], firstSeen: '2026-12-11' },
]

test('parseTodoMd 解析勾选、优先级、id 和手写项', () => {
  const md = `# Todo\n\n## P0 · 今天必须处理\n\n- [ ] **修线上** — 原因 <!-- id:t-1 -->\n\n## P2 · 知悉即可\n\n- [x] **看邮件** <!-- id:t-2 -->\n- [ ] 手写的一项\n`
  const items = parseTodoMd(md)
  assert.equal(items.length, 3)
  assert.deepEqual(items.map((i) => [i.id, i.done, i.priority, i.title]).slice(0, 2), [['t-1', false, 'P0', '修线上'], ['t-2', true, 'P2', '看邮件']])
  assert.equal(items[2].manual, true)
  assert.match(items[2].id, /^m-/)
})

test('openPrevious：勾掉的、删掉的不再带上；没有 todo.md 时全部带上；手写项保留', () => {
  const md = `## P1\n- [ ] **回复小周的拆仓建议** <!-- id:t-aaaa1111 -->\n- [ ] 我自己加的事\n`
  const open = openPrevious({ items: prev }, md)
  assert.deepEqual(open.map((i) => i.id).slice(0, 1), ['t-aaaa1111'])
  assert.equal(open.length, 2)
  assert.equal(open[1].title, '我自己加的事')
  assert.equal(openPrevious({ items: prev }, null).length, 2) // todo.md 不存在
  assert.equal(openPrevious({ items: prev }, '').length, 0) // 存在但被清空 = 不要了
  assert.equal(openPrevious({ items: prev }, '# Todo\n\n').length, 0)
  const done = `- [x] **a** <!-- id:t-aaaa1111 -->\n- [ ] **b** <!-- id:t-bbbb2222 -->`
  assert.deepEqual(openPrevious({ items: prev }, done).map((i) => i.id), ['t-bbbb2222'])
})

test('mergeTodos：沿用旧 id、按消息 id 去重、resolved 移除、未提及的结转、按优先级排序、链接取自真实消息', () => {
  const links = new Map([['om_1', 'https://l/1'], ['om_3', 'https://l/3'], ['om_4', 'https://l/4']])
  const out = mergeTodos(prev, {
    items: [
      { id: 't-aaaa1111', priority: 'p0', title: '回复小周（他追问了）', source_message_ids: ['om_4'], link: 'https://evil' },
      { priority: 'P1', title: '新的事', source_message_ids: ['om_3'] },
      { priority: 'P1', title: '新的事（重复）', source_message_ids: ['om_3'] },
    ],
    resolved_ids: [],
  }, { today: '2026-12-12', links })
  assert.equal(out.length, 3)
  assert.equal(out[0].id, 't-aaaa1111')
  assert.equal(out[0].priority, 'P0')
  assert.deepEqual(out[0].source_message_ids, ['om_1', 'om_4'])
  assert.equal(out[0].link, 'https://l/1')
  assert.equal(out[0].firstSeen, '2026-12-11')
  assert.equal(out[1].id, makeId({ source_message_ids: ['om_3'] }))
  assert.equal(out[1].link, 'https://l/3')
  assert.equal(out[2].id, 't-bbbb2222')
  assert.equal(out[2].carried, true)

  const resolved = mergeTodos(prev, { items: [], resolved_ids: ['t-bbbb2222'] }, { today: '2026-12-12' })
  assert.deepEqual(resolved.map((i) => i.id), ['t-aaaa1111'])
})

test('mergeTodos：模型没给 id，但引用了旧项的消息 → 复用旧 id', () => {
  const out = mergeTodos(prev, { items: [{ priority: 'P1', title: '换个说法', source_message_ids: ['om_2'] }] }, { today: '2026-12-12' })
  assert.ok(out.some((i) => i.id === 't-bbbb2222' && i.title === '换个说法' && !i.carried))
  assert.equal(out.length, 2)
})

test('makeId 稳定且与消息顺序无关', () => {
  assert.equal(makeId({ source_message_ids: ['b', 'a'] }), makeId({ source_message_ids: ['a', 'b'] }))
})

test('renderTodos：markdown 勾选清单可被 parseTodoMd 读回', () => {
  const items = mergeTodos([], { items: [{ priority: 'P0', title: '修线上', why: '用户受影响', source_message_ids: ['om_9'] }] }, { today: '2026-12-12', links: new Map([['om_9', 'https://l/9']]) })
  const md = renderTodos(items, { checkbox: true })
  assert.match(md, /## P0/)
  assert.match(md, /\[原消息\]\(https:\/\/l\/9\)/)
  const back = parseTodoMd(md)
  assert.equal(back[0].id, items[0].id)
  assert.equal(back[0].title, '修线上')
  assert.doesNotMatch(renderTodos(items, { checkbox: false }), /\[ \]|<!--/)
  assert.equal(renderTodos([], { checkbox: true }), '今天没有新的待办。')
})

test('formatMaterial 带消息 id、父消息上下文和"已回复"信号', () => {
  const via = (v) => new Set([v])
  const text = formatMaterial({
    asks: [{ id: 'om_1', time: '2026-12-11 14:57', sender: '小何', chatId: 'oc_abcdef123456', via: via('at'), mentionsMe: true, text: '怎么做', repliedByMe: true, parent: { sender: '我', time: '14:56', text: '注意测试质量' } }],
    notices: [{ id: 'om_n', time: '2026-12-11 18:00', sender: '邮箱助手', text: 'AWS Budgets' }],
    mine: [],
  })
  assert.match(text, /\[om_1\].*@我.*我之后已在该会话发言/)
  assert.match(text, /回复的是 → 我/)
  assert.match(text, /\[om_n\]/)
})

test('通知：只有告警白名单里的机器人交给模型，其余列在"通知"小节（去重、带链接）', () => {
  const n = (sender, text, id) => ({ id, sender, text, time: '2026-12-12 09:00', link: `https://l/${id}` })
  const { alerts, plain } = splitNotices([n('邮箱助手', 'AWS Budgets: alert threshold', 'a'), n('Sentry 告警', 'demo_backend 500 激增', 'b'), n('云文档助手', '权限变更', 'c'), n('云文档助手', '权限变更', 'd')])
  assert.deepEqual(alerts.map((m) => m.id), ['b'])
  assert.deepEqual(plain.map((m) => m.id), ['a', 'c', 'd'])
  const md = renderNotices(plain)
  assert.match(md, /## 通知/)
  assert.equal(md.split('权限变更').length, 2)
  assert.match(md, /\[查看\]\(https:\/\/l\/a\)/)
  assert.equal(renderNotices([]), '')
})
