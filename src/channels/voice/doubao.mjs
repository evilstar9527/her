import {hotwords} from './vocabulary.mjs'
import { PassThrough } from 'node:stream'
// Seeduplex 自动生成回答；只有 relay 完成分诊、请求播放后才能下发音频。
import { EventEmitter } from 'node:events'
import { getService } from '../../infrastructure/secrets.mjs'

const endpoint='wss://openspeech.bytedance.com/api/v3/duplex/realtime/dialogue'
export function duplex(socket,instructions,revision,vocabulary=hotwords()) {
  const bus=new EventEmitter()
  const send=data=>socket.send(JSON.stringify(data))
  const emit=data=>bus.emit('message',JSON.stringify(data))
  let current,latest,replacement,closed=false
  // Native replacement and automatic audio share a socket. Only started
  // identifies the stream for untagged PCM packets.
  bus.replace=(id,text,signal)=>{
    if (closed || signal.aborted || (id!=null && id!==latest) || replacement) return
    current=null
    const stream=new PassThrough({signal})
    const r=replacement={stream,id,bytes:0}
    const arm=ms=>{
      clearTimeout(r.timer)
      r.timer=setTimeout(()=>stream.destroy(Error('voice replacement timed out')),ms)
    }
    r.touch=()=>arm(3500)
    stream.once('close',()=>{
      clearTimeout(r.timer)
      if (replacement===r) replacement=null
    })
    arm(1600)
    if (id==null) send({type:'speech_text_buffer.commit',text})
    else {
      send({type:'speech_text_buffer.replacement.append',text})
      send({type:'speech_text_buffer.replacement.commit'})
    }
    return stream
  }
  const stop=()=>{
    if (closed) return
    closed=true
    replacement?.stream.destroy()
    current=null
    clearTimeout(handshake)
    socket.terminate()
    bus.emit('close')
  }
  const handshake=setTimeout(stop,6000)
  Object.defineProperties(bus,{
    readyState:{get:()=>socket.readyState},
    bufferedAmount:{get:()=>socket.bufferedAmount},
  })
  bus.terminate=stop
  socket.on('error',stop).on('close',stop)
  socket.once('open',()=>send({type:'session.create',
    extension:{asr:{extra:{context:JSON.stringify({hotwords:vocabulary})}}},
    session:{
    model:'1.2.6.1',instructions,
    audio:{input:{format:{type:'pcm',rate:16000}},output:{format:{type:'pcm_s16le',rate:24000},voice:'zh_female_vv_uranus_bigtts'}}
  }}))
  function release(t) {
    if (!t.allowed || !t.response || current!==t) return
    if (!t.started) {
      t.started=true
      emit({type:'response.created',response:{id:t.response}})
    }
    for (const event of t.events.splice(0)) {
      if (current!==t) return
      emit(event)
    }
    t.bytes=0
    if (t.done && current===t) current=null
  }
  bus.send=raw=>{
    const e=JSON.parse(raw)
    if (e.type==='input_audio_buffer.append') send({type:e.type,audio:e.audio})
    if (e.type==='response.create' && current) {
      current.allowed=true
      release(current)
    }
    if (e.type==='response.cancel' && current) current=null
  }
  socket.on('message',raw=>{
    if (closed) return
    try {
      const e=JSON.parse(raw)
      if (e.type==='error' || e.type==='session.closed') return stop()
      if (e.type==='session.created') {
        clearTimeout(handshake)
        return emit({type:'session.updated',provider:'doubao',revision})
      }
      if (e.type==='conversation.item.input_audio_transcription.started') {
        current=null
        latest=e.item_id
        replacement?.stream.destroy()
        replacement=null
        emit({type:'input_audio_buffer.speech_started',item_id:e.item_id})
        current={id:e.item_id,events:[],bytes:0}
        return
      }
      if (replacement) {
        const r=replacement
        if (e.type==='response.output_audio.started') {
          // A standalone announcement gets a fresh server-side question id.
          if (r.id==null && e.tts_type==='chat_tts_text' && e.question_id && e.question_id!==latest && e.response_id)
            r.id=e.question_id
          r.playing=e.tts_type==='chat_tts_text' && e.question_id===r.id && !!e.response_id
          if (r.playing) r.response=e.response_id
          return
        }
        if (!r.playing || (e.question_id && e.question_id!==r.id) ||
            (e.response_id && e.response_id!==r.response)) return
        if (e.type==='response.output_audio.delta' && e.delta) {
          const frame=Buffer.from(e.delta,'base64')
          r.bytes+=frame.length
          if (r.bytes>3*1024*1024 || frame.length%2) return r.stream.destroy(Error('invalid voice audio'))
          r.touch()
          r.stream.write(frame)
        } else if (e.type==='response.output_audio.done' && e.response_id===r.response) {
          r.playing=false
          clearTimeout(r.timer)
          r.stream.end()
        }
        return
      }
      const t=current
      if (!t) return
      if (e.type==='conversation.item.input_audio_transcription.delta' && e.item_id===t.id && !t.transcribed)
        return emit({type:e.type,item_id:t.id,transcript:e.delta})
      if (e.type==='conversation.item.input_audio_transcription.completed' || e.type==='conversation.item.input_audio_transcription.failed') {
        if (e.item_id!==t.id || t.transcribed) return
        t.transcribed=true
        return emit({type:'conversation.item.input_audio_transcription.completed',item_id:t.id,transcript:e.text || ''})
      }
      // 线上 PCM 分片只有 delta，没有 question_id/response_id，必须由同轮 started 绑定。
      if (e.type==='response.output_audio.started') {
        t.audio=e.tts_type!=='chat_tts_text' && e.question_id===t.id && e.response_id
        return
      }
      if (e.type==='response.output_audio.delta' && t.audio) {
        e.question_id??=t.id
        e.response_id??=t.audio
      }
      if (e.question_id!==t.id || !e.response_id || t.done) return
      t.response ||= e.response_id
      if (e.response_id!==t.response) return
      const event={response_id:t.response}
      switch (e.type) {
        case 'response.output_text.delta':
          event.type='response.audio_transcript.delta'; event.delta=e.delta; break
        case 'response.output_text.done':
          event.type='response.audio_transcript.done'; event.transcript=e.text; break
        case 'response.output_audio.delta':
          event.type='response.audio.delta'; event.delta=e.delta; break
        case 'response.output_audio.done':
          event.type='response.done'; event.response={id:t.response,status:'completed'}
          t.done=true
          break
        default: return
      }
      t.events.push(event)
      t.bytes+=raw.length
      if (t.bytes>640000 || t.events.length>512) return stop()
      release(t)
    } catch { stop() }
  })
  return bus
}

export async function connectDoubao(ws,memory) {
  const key=await getService('her.doubao','api-key')
  if (!key) throw Error('没有豆包实时语音凭据')
  const revision=memory.voiceRevision?.()
  const instructions=memory.voiceContext(false)+'\n以最新语音为准，像朋友打电话一样自然接话。短句，按语意停顿，不逐字拖长，不抢话。不要生成确认码或声称已经操作设备、设置提醒、执行任务。'
  return duplex(new ws.WebSocket(endpoint,{headers:{'X-Api-Key':key},handshakeTimeout:5000}),instructions,revision,hotwords(memory))
}
