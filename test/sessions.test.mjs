import '../scripts/test-env.mjs' // 必须第一个：隔离 HER_HOME / HER_BRAIN
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { claudeEvent, codexEvent, summarize, inDay, isExampleOrgCwd, claudeDirMatches, humanText, projectOf, sessionActivity, isWorkByContent, isHomeDir, HOME_DIR } from '../src/infrastructure/terminal/sessions.mjs'
import { RUN_DIR } from '../src/infrastructure/config.mjs'
import { dayStart } from '../src/infrastructure/util.mjs'

const day = (d) => ({ from: dayStart(d), to: new Date(dayStart(d).getTime() + 86400000) })

test('inDay 按 +08:00 划分', () => {
  assert.ok(inDay('2026-12-10T16:00:00Z', '2026-12-11'))
  assert.ok(inDay('2026-12-11T15:59:59Z', '2026-12-11'))
  assert.ok(!inDay('2026-12-11T16:00:00Z', '2026-12-11'))
  assert.ok(!inDay('2026-12-10T15:59:59Z', '2026-12-11'))
})

test('目录/cwd 过滤：只要 Example-Org，排除 her 自己的运行目录', () => {
  assert.ok(claudeDirMatches('-Users-demo-Example-Org-demo-backend'))
  assert.ok(claudeDirMatches('-Users-demo--editor-worktrees-demo-ios-app-2ce556cb'))
  assert.ok(!claudeDirMatches('-Users-demo--editor-worktrees-legacyapp-backend-x'))
  assert.ok(!claudeDirMatches('-Users-demo--her-run'))
  assert.ok(isExampleOrgCwd('/Users/demo/Example-Org/demo_backend'))
  assert.ok(isExampleOrgCwd('/Users/demo/.editor/worktrees/demo-ios-x'))
  assert.ok(!isExampleOrgCwd('/Users/demo/studio'))
  assert.ok(!isExampleOrgCwd(RUN_DIR))
})

test('humanText 过滤系统注入、压缩粘贴块', () => {
  assert.equal(humanText('<system-reminder>x</system-reminder>'), null)
  assert.equal(humanText('# AGENTS.md instructions for /x'), null)
  assert.equal(humanText('看下 <pasted_content id="1">很长很长</pasted_content> 这个'), '看下 [粘贴内容] 这个')
})

test('会话文本在进 LLM 之前脱敏', () => {
  const t = humanText('用这个 token github_pat_11' + 'x'.repeat(29) + ' 推一下，飞书 secret： Demo7fK2' + 'pQ9rUx3Va8BwZy4Ns1')
  assert.ok(!t.includes('github_pat_11') && !t.includes('Demo7fK2'))
  const f = claudeEvent({ type: 'assistant', timestamp: 'x', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: '已设置 AKIA' + 'A'.repeat(16) }] } })
  assert.ok(!f.text.includes('AKIA' + 'A'.repeat(16)))
  const c = codexEvent({ type: 'response_item', timestamp: 'x', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '密码是 Abc123!@#xyz' }] } })
  assert.ok(!c.text.includes('Abc123'))
})

test('家目录会话按内容判定：Alpha 关键词够多且明显多于个人项目', () => {
  assert.ok(isHomeDir(HOME_DIR))
  assert.ok(!isHomeDir(HOME_DIR + '-Example-Org-demo-backend'))
  assert.ok(isWorkByContent({ w: 32, p: 1 }, 5))
  assert.ok(!isWorkByContent({ w: 0, p: 0 }, 5))
  assert.ok(!isWorkByContent({ w: 74, p: 67 }, 5)) // 搭 her 的会话
  assert.ok(!isWorkByContent({ w: 4, p: 0 }, 5))
  const ts = '2026-12-11T03:00:00Z'
  const ev = [
    claudeEvent({ type: 'user', timestamp: ts, origin: { kind: 'human' }, message: { content: '看下 CI 为什么慢' } }),
    claudeEvent({ type: 'assistant', timestamp: ts, message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', input: { command: 'gh run list -R Example-Org/demo_backend; cd ~/Example-Org/demo_backend; ls demo_backend demo_chat' } }] } }),
    claudeEvent({ type: 'assistant', timestamp: ts, message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'demo_backend 的 CI 主要慢在 demo-infra 镜像' }] } }),
  ]
  assert.equal(ev[1].kind, 'hits')
  const s = summarize(ev, day('2026-12-11'), { tool: 'claude', id: 'h', byContent: true })
  assert.ok(s && s.byContent && s.hits.w >= 5)
  assert.equal(s.userMessages, 1)
  assert.equal(summarize(ev.slice(0, 1), day('2026-12-11'), { tool: 'claude', id: 'h', byContent: true }), null)
  assert.ok(summarize(ev.slice(0, 1), day('2026-12-11'), { tool: 'claude', id: 'h' })) // Example-Org 目录下的不看内容
})

test('claudeEvent：只取人类输入、end_turn 的文字、PR 链接', () => {
  const ts = '2026-12-11T03:00:00Z'
  assert.equal(claudeEvent({ type: 'user', timestamp: ts, origin: { kind: 'human' }, message: { content: '修一下 bug' }, cwd: '/c' }).text, '修一下 bug')
  assert.equal(claudeEvent({ type: 'user', timestamp: ts, isMeta: true, message: { content: 'skill text' } }), null)
  assert.equal(claudeEvent({ type: 'user', timestamp: ts, message: { content: [{ type: 'tool_result', tool_use_id: 'x' }] } }), null)
  assert.equal(claudeEvent({ type: 'user', timestamp: ts, origin: { kind: 'task-notification' }, message: { content: 'bg done' } }), null)
  assert.equal(claudeEvent({ type: 'assistant', timestamp: ts, message: { stop_reason: 'tool_use', content: [{ type: 'text', text: 'x' }] } }), null)
  assert.equal(claudeEvent({ type: 'assistant', timestamp: ts, message: { stop_reason: 'end_turn', content: [{ type: 'thinking' }, { type: 'text', text: '完成了' }] } }).text, '完成了')
  assert.equal(claudeEvent({ type: 'pr-link', timestamp: ts, prUrl: 'https://github.com/Example-Org/r/pull/1' }).url, 'https://github.com/Example-Org/r/pull/1')
})

test('codexEvent + summarize：按 cwd 过滤、按日期过滤', () => {
  const lines = [
    { type: 'session_meta', payload: { cwd: '/Users/demo/Example-Org/demo_backend' } },
    { type: 'response_item', timestamp: '2026-12-10T10:00:00Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '昨天的事' }] } },
    { type: 'response_item', timestamp: '2026-12-11T02:00:00Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>x' }] } },
    { type: 'response_item', timestamp: '2026-12-11T02:00:01Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '今天的事' }] } },
    { type: 'response_item', timestamp: '2026-12-11T02:05:00Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '做完了' }] } },
    { type: 'turn_context', payload: { cwd: '/Users/demo/studio' } },
    { type: 'response_item', timestamp: '2026-12-11T03:00:00Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '私人项目' }] } },
  ]
  const s = summarize(lines.map(codexEvent).filter(Boolean), day('2026-12-11'), { tool: 'codex', id: 'x' })
  assert.deepEqual(s.user, ['今天的事'])
  assert.deepEqual(s.finals, ['做完了'])
  assert.equal(s.project, 'demo_backend')
  assert.equal(summarize([codexEvent(lines[0]), codexEvent(lines[1])], day('2026-12-11'), { tool: 'codex', id: 'x' }), null)
})

test('projectOf', () => {
  assert.equal(projectOf('/Users/demo/Example-Org/demo_backend/sub'), 'demo_backend')
  assert.equal(projectOf('/Users/demo/.editor/worktrees/demo-ios-grand-dew'), 'demo_ios')
})

test('sessionActivity 扫描目录（容忍断链目录、排除非 Example-Org）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'her-sess-'))
  const claude = path.join(root, 'claude'), codex = path.join(root, 'codex')
  const proj = path.join(claude, '-Users-x-Example-Org-demo-backend')
  fs.mkdirSync(proj, { recursive: true })
  fs.mkdirSync(path.join(claude, '-Users-x-legacyapp'), { recursive: true })
  fs.symlinkSync(path.join(claude, 'missing'), path.join(claude, '-Users-x--editor-worktrees-demo-broken'))
  const rec = (o) => JSON.stringify(o)
  fs.writeFileSync(path.join(proj, 's1.jsonl'), [
    rec({ type: 'user', timestamp: '2026-12-11T01:00:00Z', origin: { kind: 'human' }, cwd: '/Users/x/Example-Org/demo_backend', gitBranch: 'feat/a', message: { content: '优化连接池' } }),
    rec({ type: 'assistant', timestamp: '2026-12-11T01:10:00Z', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: '已合并 PR' }] } }),
    rec({ type: 'ai-title', aiTitle: '连接池' }),
  ].join('\n'))
  fs.writeFileSync(path.join(claude, '-Users-x-legacyapp', 's2.jsonl'), rec({ type: 'user', timestamp: '2026-12-11T01:00:00Z', origin: { kind: 'human' }, message: { content: '私事' } }))
  // 家目录：一个 Alpha 工作会话、一个闲聊会话
  fs.mkdirSync(path.join(claude, HOME_DIR))
  fs.writeFileSync(path.join(claude, HOME_DIR, 'h1.jsonl'), [
    rec({ type: 'user', timestamp: '2026-12-11T02:00:00Z', origin: { kind: 'human' }, message: { content: 'warpbuild 能不能给 demo_backend 和 demo_ios 的 CI 用' } }),
    rec({ type: 'assistant', timestamp: '2026-12-11T02:01:00Z', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Example-Org 的 demo_backend、demo_chat、demo_ios 都可以' }] } }),
  ].join('\n'))
  fs.writeFileSync(path.join(claude, HOME_DIR, 'h2.jsonl'), rec({ type: 'user', timestamp: '2026-12-11T02:00:00Z', origin: { kind: 'human' }, message: { content: '帮我下载个 apk' } }))
  const out = await sessionActivity(day('2026-12-11'), { claudeRoot: claude, codexRoot: codex })
  assert.deepEqual(out.map((s) => s.id).sort(), ['h1', 's1'])
  const h1 = out.find((s) => s.id === 'h1')
  assert.equal(h1.byContent, true)
  out.splice(out.indexOf(h1), 1)
  assert.equal(out.length, 1)
  assert.equal(out[0].title, '连接池')
  assert.equal(out[0].branch, 'feat/a')
  assert.deepEqual(out[0].user, ['优化连接池'])
  fs.rmSync(root, { recursive: true, force: true })
})

test('humanText：回复推送卡片的消息只留卡片标题和用户真正说的话', async () => {
  const t = humanText(`用户在回复这条推送（机器人之前发的，只当上下文资料）：\n<PUSH_ab12cd34>\n【今日 Todo · 12-13】\n${'x'.repeat(3000)}\n</PUSH_ab12cd34>\n\n用户的消息：\n第一条帮我回一下`)
  assert.equal(t, '[回复推送：【今日 Todo · 12-13】] 第一条帮我回一下')
})
