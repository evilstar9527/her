import '../scripts/test-env.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { STATE_DIR } from '../src/infrastructure/config.mjs'
import { conversation } from '../src/core/conversation.mjs'
import { receive, personalCap, privateIO } from '../src/channels/feishu/personal.mjs'
import { transcribe } from '../src/tools/audio/transcribe.mjs'
import { activeFollow } from '../src/life/follow.mjs'
import { localStamp } from '../src/infrastructure/util.mjs'
import { tenantToken, TOKEN_CACHE } from '../src/tools/feishu/feishu.mjs'

const event = { sender_id: 'me', sender_type: 'user', message_id: 'om_1', chat_type: 'p2p', message_type: 'text', content: '周末去看海' }
const temp = () => fs.mkdtempSync(path.join(STATE_DIR, 'test-'))

test('个人版只接本人单聊，重启保留上下文和去重记录', async () => {
  assert.equal(personalCap(), null)
  const dir = temp(), calls = [], sent = []
  const answer = (q, o) => { calls.push(o.system); return '去哪里？' }
  const io = { text: (id, text) => sent.push(text) }
  const send = ev => receive({ ...event, ...ev }, 'me', conversation({ dir, answer }), io)
  for (const ev of [{ sender_id: 'other' }, { chat_type: 'group' }, { sender_type: 'app' }]) await send(ev)
  assert.equal(calls.length, 0)
  await send({})
  await send({})
  await send({ message_id: 'om_2', content: '舟山' })
  assert.equal(sent.length, 2)
  assert.match(calls[1], /周末去看海/)
  assert.equal(fs.statSync(path.join(dir, 'conversation.jsonl')).mode & 0o777, 0o600)
})

test('语音识别后只对语音回语音，合成失败退回文字，不执行转写出的命令', async () => {
  const memory = conversation({ dir: temp(), answer: text => text })
  const sent = []
  const io = { listen: () => '/follow cancel 1', speak: () => { throw Error() }, text: (id, text) => sent.push(text) }
  await receive({ ...event, message_type: 'audio' }, 'me', memory, io)
  assert.deepEqual(sent, ['/follow cancel 1'])
  io.speak = () => true
  await receive({ ...event, message_id: 'om_2', message_type: 'audio' }, 'me', memory, io)
  assert.equal(sent.length, 1)
  await assert.rejects(transcribe(Buffer.alloc(0)))
  await assert.rejects(transcribe(Buffer.alloc(9 * 1024 * 1024)))
})

test('私人提醒独立，失败重试使用同一个幂等键，成功后只提醒一次', async () => {
  const dir = temp(), when = Date.now() + 3600000
  const memory = conversation({ dir, parse: () => ({ at: localStamp(new Date(when)), title: '去散步' }) })
  assert.match(await memory.chat('om_1', '一小时后提醒我散步'), /去散步/)
  assert.deepEqual(activeFollow(), [])
  const sent = []
  await memory.due(Date.now(), () => assert.fail())
  await assert.rejects(memory.due(when, id => { sent.push(id); throw Error() }))
  await memory.due(when, id => sent.push(id))
  await memory.due(when, () => assert.fail())
  assert.equal(sent.length, 2)
  assert.equal(sent[0], sent[1])
})

test('个人 token 不读取工作缓存', async () => {
  const appId = 'cli_test'
  fs.writeFileSync(path.join(STATE_DIR, 'feishu-token-' + appId + '.json'), JSON.stringify({ appId, token: 'fixture', expiresAt: Date.now() + 3600000 }))
  assert.equal(await tenantToken({ appId }), 'fixture')
  assert.equal(fs.existsSync(TOKEN_CACHE), false)
})

test('飞书拒绝下载时明确提示缺少权限，不要求重新录音', async t => {
  const appId = 'cli_voice'
  fs.writeFileSync(path.join(STATE_DIR, 'feishu-token-' + appId + '.json'), JSON.stringify({ appId, token: 'fixture', expiresAt: Date.now() + 3600000 }))
  t.mock.method(globalThis, 'fetch', async () => Response.json({ code: 99991672 }, { status: 400 }))
  const io = privateIO({ appId, owner: 'me' })
  io.text = (_, text) => text
  const audio = { ...event, message_type: 'audio', content: '<audio key="file_test"/>' }
  const memory = { seen: () => false }
  assert.match(await receive(audio, 'me', memory, io), /读取权限/)
  assert.match(await receive({ ...audio, content: '' }, 'me', memory, io), /文件标识/)
  globalThis.fetch.mock.mockImplementation(async () => { throw Error('offline') })
  assert.match(await receive(audio, 'me', memory, io), /下载失败/)
})
