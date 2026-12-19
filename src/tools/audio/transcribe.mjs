// 录音只经内存转码。限制协议、时长和输出大小，避免读取音频内引用的文件或网址。
import { recognize } from '../../infrastructure/models/gateway.mjs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { config, STATE_DIR } from '../../infrastructure/config.mjs'
import { run, redact } from '../../infrastructure/util.mjs'

const decode = promisify(execFile)
export async function transcribe(audio, { model = path.join(STATE_DIR, 'models', 'ggml-large-v3-turbo-q5_0.bin') } = {}) {
  if (!audio?.length || audio.length > 8 * 1024 * 1024) throw new RangeError('请录一段两分钟以内的语音')
  const task = decode(config.companion.voice.ffmpeg, [
    '-v','error','-protocol_whitelist','pipe','-format_whitelist','mov,matroska,webm,wav,ogg,mp3,aac',
    '-i','pipe:0','-vn','-t','121','-ac','1','-ar','16000','-f','wav','pipe:1',
  ], { timeout:15000, encoding:'buffer', maxBuffer:4000000 })
  task.child.stdin.on('error', () => {})
  task.child.stdin.end(audio)
  const { stdout } = await task
  if (stdout.length > 120 * 32000 + 128) throw new RangeError('语音超过两分钟')
  let transcript
  if (config.companion.voice.provider==='bailian') transcript=await recognize(stdout).catch(()=>null)
  const result = transcript!=null ? {stdout:transcript} : await run('whisper-cli', ['-m',model,'-t','2','-l','zh','-nt','-np','-otxt','-of','-','-f','-'], { input:stdout, timeout:90000 })
  const text = redact(result.stdout.trim())
  if (!text) throw Object.assign(Error('没听清，换个安静的地方再试试'), { code: 'NO_SPEECH' })
  return text
}
