import { config } from '../config.mjs'
import { bailianKey } from './bailian.mjs'

const base=()=>config.gate.bailian.base
import {modelRequest} from './request.mjs'

export async function recognize(wav,{fetch:request=globalThis.fetch,key}={}) {
  key ||= await bailianKey()
  if (!key) throw Error('没有百炼语音凭据')
  const r=await modelRequest(base()+'/chat/completions',{model:'qwen3-asr-flash',messages:[{role:'user',content:[
    {type:'input_audio',input_audio:{data:'data:audio/wav;base64,'+wav.toString('base64')}}
  ]}]},{key,signal:AbortSignal.timeout(20000),fetchFn:request})
  if (!r.ok) {
    await r.body?.cancel?.().catch(()=>{})
    throw Object.assign(Error('百炼转写失败'),{status:r.status})
  }
  const text=(await r.json()).choices?.[0]?.message?.content
  if (typeof text!=='string') throw Error('百炼转写响应异常')
  return text
}

export async function generate(text,cfg,key,request,settle) {
  const url=new URL('/api/v1/services/aigc/multimodal-generation/generation',base())
  const signal=AbortSignal.timeout(45000)
  let r
  try {
    r=await modelRequest(url,{model:cfg.model,input:{text,voice:cfg.voiceId,language_type:'Chinese'}},
      {key,signal,fetchFn:request})
  } catch(e) {
    if (['ENOTFOUND','EAI_AGAIN','ECONNREFUSED','ENETUNREACH'].includes(e.cause?.code)) settle(null)
    throw Error('百炼语音合成请求失败')
  }
  if (!r.ok) {
    if (r.status>=400 && r.status<500) settle(null)
    throw Error('百炼语音合成失败 HTTP '+r.status)
  }
  const j=await r.json()
  const billed=j.usage?.characters
  if (!Number.isSafeInteger(billed) || billed<=0) throw Error('百炼语音用量响应异常')
  settle(billed)
  // 临时签名地址只用于下载，不附带 API Key，不输出到日志。
  try {
    const file=new URL(j.output.audio.url)
    if (file.protocol==='http:') file.protocol='https:'
    if (file.origin!=='https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com') throw Error()
    const response=await request(file,{signal,redirect:'error'})
    if (!response.ok) throw Error()
    let size=0
    const chunks=[]
    for await (const chunk of response.body) {
      if ((size+=chunk.length)>16*1024*1024) throw Error()
      chunks.push(chunk)
    }
    const wav=Buffer.concat(chunks)
    if (wav.toString('ascii',0,4)!=='RIFF' || wav.toString('ascii',8,12)!=='WAVE') throw Error()
    // 百炼的流式 WAV 头使用占位长度，时长按实际可用 PCM 计算。
    const bytesPerSec=wav.readUInt32LE(28)
    for (let i=12;i+8<=size;) {
      const len=wav.readUInt32LE(i+4)
      if (wav.toString('ascii',i,i+4)==='data' && bytesPerSec && len && size>i+8)
        return {wav,billed,durationMs:Math.ceil(Math.min(len,size-i-8)*1000/bytesPerSec)}
      i+=8+len+(len%2)
    }
    throw Error()
  } catch { throw Error('百炼语音下载失败或 WAV 格式不正确') }
}
