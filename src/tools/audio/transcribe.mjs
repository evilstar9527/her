// 录音只经内存转码。限制协议、时长和输出大小，避免读取音频内引用的文件或网址。
import { recognize } from '../../infrastructure/models/gateway.mjs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { config, STATE_DIR } from '../../infrastructure/config.mjs'
import { run, redact } from '../../infrastructure/util.mjs'

const decode = promisify(execFile)
// The Android recorder already supplies bounded, mono 16 kHz PCM.
function nativeWave(b){
  return b.length>44 && b.length%2===0 && b.toString('latin1',0,4)==='RIFF' &&
    b.readUInt32LE(4)===b.length-8 && b.toString('latin1',8,16)==='WAVEfmt ' &&
    b.readUInt32LE(16)===16 && b.readUInt16LE(20)===1 && b.readUInt16LE(22)===1 &&
    b.readUInt32LE(24)===16000 && b.readUInt32LE(28)===32000 &&
    b.readUInt16LE(32)===2 && b.readUInt16LE(34)===16 &&
    b.toString('latin1',36,40)==='data' && b.readUInt32LE(40)===b.length-44
}

async function normalize(audio){
  if(nativeWave(audio)){
    if(audio.length-44>120*32000)throw new RangeError('语音超过两分钟')
    return audio
  }
  const task = decode(config.companion.voice.ffmpeg, [
    '-v','error','-protocol_whitelist','pipe','-format_whitelist','mov,matroska,webm,wav,ogg,mp3,aac',
    '-i','pipe:0','-vn','-t','121','-ac','1','-ar','16000','-f','wav','pipe:1',
  ], { timeout:15000, encoding:'buffer', maxBuffer:4000000 })
  task.child.stdin.on('error', () => {})
  task.child.stdin.end(audio)
  const { stdout } = await task
  if (stdout.length > 120 * 32000 + 128) throw new RangeError('语音超过两分钟')
  return stdout
}

export async function transcribe(audio, { asr=recognize, model = path.join(STATE_DIR, 'models', 'ggml-large-v3-turbo-q5_0.bin') } = {}) {
  if (!audio?.length || audio.length > 8 * 1024 * 1024) throw new RangeError('请录一段两分钟以内的语音')
  const stdout=await normalize(audio)
  let transcript
  if (config.companion.voice.provider==='bailian'){
    try{transcript=await asr(stdout)}
    catch(error){
      // A gateway has no local Whisper installation. Preserve the real failure.
      if(process.env.HER_EDGE_DIR)throw error
    }
  }
  const result = transcript!=null ? {stdout:transcript} : await run('whisper-cli', ['-m',model,'-t','2','-l','zh','-nt','-np','-otxt','-of','-','-f','-'], { input:stdout, timeout:90000 })
  const text = redact(result.stdout.trim())
  if (!text) throw Object.assign(Error('没听清，换个安静的地方再试试'), { code: 'NO_SPEECH' })
  return text
}
