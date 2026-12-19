import '../scripts/test-env.mjs' // 必须第一个：隔离 HER_HOME / HER_BRAIN
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { handle, serve, PROTOCOL_VERSION } from '../src/channels/mcp/brain-server.mjs'

const mk = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'her-mcp-'))
  fs.writeFileSync(path.join(root, 'people.md'), '# 人物\n- 小林：上级\n')
  return root
}
const call = (root, name, args, id = 1) => handle({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }, { root, now: new Date('2026-12-11T10:00:00+08:00') })

test('initialize / ping / tools/list / 通知 / 未知方法', () => {
  const init = handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 't' } } })
  assert.equal(init.result.protocolVersion, '2025-06-18')
  assert.ok(init.result.capabilities.tools)
  assert.equal(init.result.serverInfo.name, 'her-brain')
  assert.deepEqual(handle({ jsonrpc: '2.0', id: 2, method: 'ping' }).result, {})
  assert.deepEqual(handle({ jsonrpc: '2.0', id: 3, method: 'tools/list' }).result.tools.map((t) => t.name), ['brain_search', 'brain_read', 'brain_remember', 'brain_prefer', 'brain_forget'])
  assert.equal(handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null)
  assert.equal(handle({ jsonrpc: '2.0', id: 4, method: 'nope' }).error.code, -32601)
  assert.equal(handle({ id: 5 }).error.code, -32600)
  assert.equal(handle({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'rm_rf' } }).error.code, -32602)
})

test('brain_search / brain_read', () => {
  const root = mk()
  assert.match(call(root, 'brain_search', { query: '小林' }).result.content[0].text, /people\.md/)
  assert.equal(call(root, 'brain_search', { query: '' }).result.isError, true)
  assert.match(call(root, 'brain_read', { path: 'people.md' }).result.content[0].text, /小林/)
  const bad = call(root, 'brain_read', { path: '../../../etc/passwd' }).result
  assert.equal(bad.isError, true)
  assert.match(bad.content[0].text, /不在 brain 内/)
  assert.equal(call(root, 'brain_read', { path: 'nope.md' }).result.isError, true)
  fs.mkdirSync(path.join(root, '.git'))
  fs.writeFileSync(path.join(root, '.git', 'config'), '[remote] url = https://x-access-token:abc@github.com/x')
  const git = call(root, 'brain_read', { path: '.git/config' }).result
  assert.equal(git.isError, true)
  assert.match(git.content[0].text, /隐藏路径/)
  assert.doesNotMatch(call(root, 'brain_search', { query: 'remote' }).result.content[0].text, /\.git/)
})

test('brain_remember 只追加到 inbox，拒绝穿越和密钥值', () => {
  const root = mk()
  const r = call(root, 'brain_remember', { file: 'people.md', content: '- 小何：后端', reason: '新同事' }).result
  assert.equal(r.isError, false)
  const inbox = fs.readFileSync(path.join(root, 'inbox/2026-12-11.md'), 'utf8')
  assert.match(inbox, /建议写入 people\.md/)
  assert.match(inbox, /小何/)
  assert.equal(fs.readFileSync(path.join(root, 'people.md'), 'utf8'), '# 人物\n- 小林：上级\n')
  assert.equal(call(root, 'brain_remember', { file: '../x.md', content: 'a', reason: 'b' }).result.isError, true)
  assert.equal(call(root, 'brain_remember', { file: 'secrets.md', content: 'token ghp_abcdef' + 'x'.repeat(26), reason: 'b' }).result.isError, true)
  assert.equal(call(root, 'brain_remember', { file: 'a.md', content: '', reason: 'b' }).result.isError, true)
  for (const content of ['飞书 secret: Demo7fK2' + 'pQ9rUx3Va8BwZy4Ns1', 'github_pat_11' + 'x'.repeat(28), 'aws wJalrXUtnFEMI' + 'AbC9xY1mP0qR8zK2sT7nV6uH3']) {
    assert.equal(call(root, 'brain_remember', { file: 'x.md', content, reason: 'b' }).result.isError, true, content)
  }
  assert.ok(!fs.readFileSync(path.join(root, 'inbox/2026-12-11.md'), 'utf8').includes('Demo'))
})

test('serve：stdio 按行收发 JSON-RPC，坏 JSON 返回 Parse error', async () => {
  const input = new PassThrough(), output = new PassThrough()
  const done = serve({ input, output, root: mk() })
  const lines = []
  output.on('data', (d) => lines.push(...d.toString().split('\n').filter(Boolean)))
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n')
  input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  input.write('not json\n')
  input.end(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }) + '\n')
  await done
  const msgs = lines.map((l) => JSON.parse(l))
  assert.equal(msgs.length, 3)
  assert.equal(msgs[0].id, 1)
  assert.equal(msgs[1].error.code, -32700)
  assert.deepEqual(msgs[2], { jsonrpc: '2.0', id: 2, result: {} })
})

import http from 'node:http'
import { serveHttp } from '../src/channels/mcp/rpc.mjs'
import { handle as mailHandle } from '../src/channels/mcp/mail-server.mjs'
test('审查（邮箱 1）：HTTP 版 MCP 只认带令牌、Host 是本机的请求', async () => {
  const token = globalThis.crypto.randomUUID()
  const s2 = await serveHttp(mailHandle, { port: 0, token })
  const port = s2.address().port
  const post = (body, headers = {}) => fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}`, ...headers }, body: JSON.stringify(body) })
  try {
    const list = await post({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    assert.equal(list.status, 200)
    assert.deepEqual((await list.json()).result.tools.map((t) => t.name).sort(), ['mail_draft_create', 'mail_draft_update', 'mail_read', 'mail_search', 'mail_thread'])
    assert.equal((await post({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { authorization: '' })).status, 401)
    assert.equal((await post({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { authorization: 'Bearer wrong-token-0123456789' })).status, 401)
    const badHost = await new Promise((resolve, reject) => { // fetch 改不了 Host 头：用 http.request
      const req = http.request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: { host: `evil.example:${port}`, authorization: `Bearer ${token}`, 'content-type': 'application/json' } }, (res) => { res.resume(); resolve(res.statusCode) })
      req.on('error', reject); req.end('{"jsonrpc":"2.0","id":1,"method":"tools/list"}')
    })
    assert.equal(badHost, 403)
    assert.equal((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202)
    const get = await fetch(`http://127.0.0.1:${port}/mcp`, { headers: { authorization: `Bearer ${token}` } })
    assert.equal(get.status, 405)
  } finally { s2.close() }
  assert.throws(() => serveHttp(mailHandle, { port: 1, token: 'short' }), /令牌/)
})
