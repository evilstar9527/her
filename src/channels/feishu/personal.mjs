import path from 'node:path'
import readline from 'node:readline'
import { spawn } from 'node:child_process'
import { config, STATE_DIR } from '../../infrastructure/config.mjs'
import { childEnv, log, readJSON } from '../../infrastructure/util.mjs'
import { acceptEvent, fromEvent } from '../../tasks/thread-state.mjs'
import { tenantToken, botApi, cardUuid, uploadFile } from '../../tools/feishu/feishu.mjs'
import { voiceOn, synthesize } from '../../tools/feishu/voice.mjs'
import { transcribe } from '../../tools/audio/transcribe.mjs'
import { workBridge } from '../../tools/work/bridge.mjs'
import { conversation, PRIVATE_DIR } from '../../core/conversation.mjs'

const audioErrors = {
  resource: '这条语音缺少飞书文件标识，暂时无法读取。',
  permission: '飞书没有授权我下载这条语音，需要检查机器人的消息读取权限。不用重录。',
  download: '这条语音暂时下载失败了，可以稍后重试或先打字。',
  size: '这段语音太长或太大了，请分成两分钟以内的小段发给我。',
  empty: '没听清，可以再说一遍吗？',
  transcribe: '语音收到了，但转写服务出了问题。可以先打字。',
}
class AudioError extends Error {}

async function download(appId, id, content) {
  const key = content.match(/\bfile_[\w-]+/)?.[0]
  if (!key || !/^om_[\w-]+$/.test(id)) throw new AudioError('resource')
  const url = config.feishu.base + '/open-apis/im/v1/messages/' + id + '/resources/' + key + '?type=file'
  const res = await fetch(url, { headers: { Authorization: 'Bearer ' + await tenantToken({ appId }) }, signal: AbortSignal.timeout(20000), redirect: 'error' })
  if (!res.ok || res.headers.get('content-type')?.includes('json')) {
    const { code } = await res.json().catch(() => ({})) || {}
    throw new AudioError(code === 99991672 ? 'permission' : 'download')
  }
  const chunks = []
  let size = 0
  for await (const chunk of res.body) {
    size += chunk.length
    if (size > 8 * 1024 * 1024) throw new AudioError('size')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

async function listen(appId, id, content) {
  const audio = await download(appId, id, content).catch(e => {
    throw e instanceof AudioError ? e : new AudioError('download')
  })
  try { return await transcribe(audio) }
  catch (e) {
    throw new AudioError(e instanceof RangeError ? 'size' : e.code === 'NO_SPEECH' ? 'empty' : 'transcribe')
  }
}

export function privateIO({ appId, owner }) {
  const send = (id, type, content) => botApi('POST', '/open-apis/im/v1/messages?receive_id_type=open_id', {
    receive_id: owner, msg_type: type, content: JSON.stringify(content), uuid: cardUuid({ id, type }, owner),
  }, appId)
  return {
    listen: (id, text) => listen(appId, id, text),
    text: (id, text) => send(id, 'text', { text }),
    async speak(id, text) {
      if (!voiceOn() || text.length > config.companion.voice.maxChars) return false
      const { opus, durationMs } = await synthesize(text)
      const file_key = await uploadFile(opus, 'companion.opus', 'opus', durationMs, appId)
      return send(id, 'audio', { file_key })
    },
  }
}

export async function receive(ev, owner, memory, io, work) {
  if (!acceptEvent(ev, owner).ok) return
  const { messageId: id, text, msgType, replyTo } = fromEvent(ev)
  if (memory.seen(id)) return
  const audio = msgType === 'audio'
  if (!audio && msgType !== 'text') return io.text(id, '这里可以给我发文字或语音。')
  let input = text
  if (audio) {
    try { input = await io.listen(id, text) }
    catch (e) {
      const reason = e instanceof AudioError ? e.message : 'transcribe'
      log('个人版语音处理失败 ' + reason)
      return io.text(id, audioErrors[reason])
    }
  }
  if (input.length > 4000) return io.text(id, '这条太长了，分成几段发给我吧。')
  const tasks=memory.hasExecution?.()
  const created=Number(ev.create_time)
  if(tasks && created && Date.now()-created>600000)return
  if (await work?.handle({ id, text:input, audio, created,structured:tasks })) return
  let reply
  try { reply = await memory.chat(id, input, audio, replyTo) }
  catch { return io.text(id, '刚才没能处理这条消息，请稍后再发一次。') }
  let receipt
  if (audio) {
    try { receipt = await io.speak(id, reply) } catch { log('个人版语音回复失败，转文字') }
  }
  if (!receipt) receipt = await io.text(id, reply)
  memory.delivered?.(id, receipt?.message_id)
}

// 只在正式 chat 进程启用。专用 profile 收消息，发消息始终显式指定应用和收件人。
export function personalCap(shared) {
  const settings = readJSON(path.join(STATE_DIR, 'personal.json'), null)
  if (!settings) return null
  const { owner, appId } = settings
  if (!/^ou_[a-f0-9]{32}$/.test(owner) || !/^cli_[a-z0-9]+$/.test(appId) || appId === config.feishu.appId) {
    log('个人版配置无效，停止接收个人消息')
    return null
  }
  const io = privateIO(settings)
  const memory = shared || conversation()
  let work
  let child, retry, stopped = false, pending = null, nextCheck = 0
  function enqueue(fn) {
    const task = Promise.resolve(pending).then(fn).catch(() => log('个人版消息处理失败'))
    pending = task
    task.finally(() => { if (pending === task) pending = null })
  }
  function start() {
    if (stopped) return
    child = spawn(config.feishu.larkCli, ['--profile', 'companion', 'event', 'consume', 'im.message.receive_v1', '--as', 'bot'],
      { cwd: PRIVATE_DIR, env: childEnv(), stdio: ['pipe', 'pipe', 'pipe'] })
    child.on('error', () => log('个人版事件流启动失败'))
    child.once('close', () => {
      if (!stopped) retry = setTimeout(start, 10000)
    })
    readline.createInterface({ input: child.stdout }).on('line', line => {
      try {
        const ev = JSON.parse(line)
        if (acceptEvent(ev, owner).ok) enqueue(() => receive(ev, owner, memory, io, work))
      } catch { log('个人版事件格式异常') }
    })
    readline.createInterface({ input: child.stderr }).on('line', line => {
      const status = line.match(/feishu-websocket:\s*(\w+)/)?.[1]
      if (status) log('个人版长连接 ' + status)
    })
  }
  return {
    name: 'personal', onStart:start,
    bindWork(d) {
      const enabled = !!config.feishu.userOpenId && d.cfg.ownerOpenId === config.feishu.userOpenId
      if (!enabled) log('工作收件人与工作入口本人不匹配，个人版派单已停用')
      work = workBridge(d, io.text, enabled,undefined,undefined,memory.toolResults,memory.agent,memory.workers?.review)
      memory.bindTasks(work)
      return work
    },
    inflight: () => [pending].filter(Boolean),
    onShutdown() { stopped = true; clearTimeout(retry); child?.kill() },
    onHeartbeat(now) {
      if (now < nextCheck || pending) return
      nextCheck = now + 30000
      enqueue(() => memory.due(now, io.text))
    },
  }
}
