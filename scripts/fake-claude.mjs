#!/usr/bin/env node
// 测试用假 claude：读 stdin 的 prompt，按 stream-json 输出 init / assistant / result。
// prefix=yes/no 表示 --append-system-prompt 里有没有飞书私信说明。prompt 里的指令：
//   FAKE_SLEEP=<ms> 先睡这么久；FAKE_ERROR 以错误结束；FAKE_LONG=<n> 输出 n 个字；FAKE_TOKENS=<n> 上下文 n token；
//   FAKE_OUTBOX=<文件名> 往 $HER_CHAT_OUTBOX 写一个文件；FAKE_ATTACH=<文件名> 在 outbox 写一个文件并用 `her attach` 发出（输出拼进回复）；
//   --resume missing-* 模拟会话不存在。带 --include-partial-messages 时先按 stream_event 分两段吐出正文（FAKE_STREAM_GAP=<ms> 两段之间停多久）；
//   --effort 的值回显在 effort= 里。
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
const args = process.argv.slice(2)
const ri = args.indexOf('--resume')
const resume = ri >= 0 ? args[ri + 1] : null
const si = args.indexOf('--append-system-prompt')
const system = si >= 0 ? args[si + 1] : ''
let prompt = ''
for await (const c of process.stdin) prompt += c
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n')
if (resume?.startsWith('missing')) {
  out({ type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0, session_id: resume, total_cost_usd: 0, errors: [`No conversation found with session ID: ${resume}`], startup_failure_reason: 'resume_target_not_found' })
  process.exit(1)
}
const sid = resume || `fake-sess-${process.pid}`
out({ type: 'system', subtype: 'init', session_id: sid, cwd: process.cwd(), mcp_servers: [] })
out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] } })
const sleep = Number(prompt.match(/FAKE_SLEEP=(\d+)/)?.[1] || 0)
if (sleep) await new Promise((r) => setTimeout(r, sleep))
const box = prompt.match(/FAKE_OUTBOX=(\S+)/)?.[1]
if (box && process.env.HER_CHAT_OUTBOX) fs.writeFileSync(path.join(process.env.HER_CHAT_OUTBOX, box), `# ${box}\n生成的文件\n`)
let attached = ''
const att = prompt.match(/FAKE_ATTACH=(\S+)/)?.[1]
if (att && process.env.HER_CHAT_OUTBOX) {
  const f = path.join(process.env.HER_CHAT_OUTBOX, att)
  fs.writeFileSync(f, 'attached via her attach\n')
  attached = execFileSync(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'her'), 'attach', f, '--name', `显示-${att}`], { encoding: 'utf8' }).trim()
}
const tokens = Number(prompt.match(/FAKE_TOKENS=(\d+)/)?.[1] || 1000)
const firstLine = prompt.trim().split('\n').at(-1)
const long = Number(prompt.match(/FAKE_LONG=(\d+)/)?.[1] || 0)
const ei = args.indexOf('--effort')
const text = `echo: ${firstLine} | resume=${resume || 'none'} | prefix=${system.includes('飞书私信') ? 'yes' : 'no'} | strict=${args.includes('--strict-mcp-config') ? 'yes' : 'no'} | chat=${process.env.HER_CHAT || ''} | effort=${ei >= 0 ? args[ei + 1] : 'none'} | cwd=${process.cwd()}${attached ? ` | attach=${attached}` : ''}${long ? `\n${'长'.repeat(long)}` : ''}`
if (args.includes('--include-partial-messages')) {
  const ev = (event) => out({ type: 'stream_event', event, session_id: sid, parent_tool_use_id: null })
  ev({ type: 'message_start', message: {} })
  ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
  const half = Math.ceil(text.length / 2)
  ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: text.slice(0, half) } })
  const gap = Number(prompt.match(/FAKE_STREAM_GAP=(\d+)/)?.[1] || 0)
  if (gap) await new Promise((r) => setTimeout(r, gap))
  ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: text.slice(half) } })
  ev({ type: 'content_block_stop', index: 0 })
}
out({ type: 'assistant', message: { usage: { input_tokens: 10, cache_read_input_tokens: tokens - 10, cache_creation_input_tokens: 0, output_tokens: 5 }, content: [{ type: 'text', text }] } })
if (prompt.includes('FAKE_ERROR')) out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'boom', session_id: sid, total_cost_usd: 0.01, errors: ['fake failure'] })
else out({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: sid, total_cost_usd: 0.1234, duration_ms: 5, num_turns: 2 })
