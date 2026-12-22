import {taskRequest} from '../../mind/task-intent.mjs'
import {privateOnly} from '../../mind/privacy.mjs'
import {randomUUID} from 'node:crypto'
import {containsSecret} from '../../infrastructure/util.mjs'

// Realtime provider events and transcript boundaries.
export function bindCloud({cloud,call,wechat,record,interrupt,jobs,phone,schedule,fail,send,memory,watchdog,preload,respond,
    turnError,agent,infer,compactSpeech,think,preview,output,discard,requestReply}){
  cloud.on('reconnecting',()=>{
    call.planning=null
    wechat.clear();call.inboxId=null
    if (call.closed) return
    record('reconnect')
    if(call.ready)call.last=Date.now()
    call.ready=false
    interrupt()
    call.abandoned=0
    call.turn=null
    clearTimeout(call.timer)
    call.timer=null
    jobs.consume('')
    phone.send('clear')
  })
  cloud.on('refreshed',data=>{call.baseline=JSON.parse(data).revision; call.dirty=false; schedule()})
  cloud.on('error', fail).on('close', fail)
  cloud.on('message', raw => {
    try {
      const e = JSON.parse(raw)
      if(phone.connected===false && !e.type.startsWith('session.'))return
      switch (e.type) {
        case 'session.created':
          send('session.update', { session: {
            modalities: ['text','audio'], instructions: memory.voiceContext(true), voice: 'Tina',
            input_audio_format: 'pcm16', output_audio_format: 'pcm16',
            input_audio_transcription: { model: 'gummy-realtime-v1' },
            turn_detection: { type: 'server_vad', create_response:false, threshold: 0.5, prefix_padding_ms: 450, silence_duration_ms: 200 },
          } })
          break
        case 'session.updated': if(!call.established)record('callReady'); call.established=true; call.baseline=e.revision; call.dirty=false; call.duplex=e.provider==='doubao'; call.ready = true; phone.send('ready'); schedule(); break
        case 'input_audio_buffer.speech_started':
          record('speechStart')
          call.last = Date.now()
          if (call.muted) break
          const cutAt=call.turn?.first?performance.now():null
          if (cutAt!=null) record('interrupt')
          if (call.duplex && call.turn?.started && !call.turn.holding) call.dirty=true
          interrupt(true)
          // VAD can split a short pause after a name or between clauses.
          const parts = call.turn?.holding || (call.turn?.stopped && !call.turn.started) ? call.turn.parts : new Map()
          parts.set(e.item_id,null)
          call.turn = { seq: ++call.seq, id: e.item_id, key:randomUUID(), at:parts.size>1?call.turn.at:Date.now(), taskRevision:parts.size>1?call.turn.taskRevision:memory.taskRevision?.(), parts }
          if (call.duplex) watchdog(call.turn,12000)
          phone.send('clear')
          if(cutAt!=null)record('clearSent',performance.now()-cutAt)
          break
        case 'input_audio_buffer.committed':
          if (call.turn && !call.turn.started && !call.turn.stopped && (!call.turn.id || call.turn.id === e.item_id)) {
            if (!call.turn.id) { call.turn.parts.delete(call.turn.id); call.turn.parts.set(e.item_id,null) }
            call.turn.id = e.item_id
            const t = call.turn
            t.stopped = Date.now()
            if(t.partialText && !call.muted && !call.quiet)preload(t,t.partialText)
            t.timeout = setTimeout(()=>{
              if (call.turn === t && !t.started) { t.user = ''; respond(t).catch(()=>turnError(t)) }
            },6000)
          }
          break
        case 'conversation.item.input_audio_transcription.delta': {
          // Partial recognition can only warm a read-only decision.
          const text=e.transcript
          if(call.duplex && call.turn && call.turn.id===e.item_id && !call.turn.started &&
              !call.turn.finalAt && text && call.turn.lastHypothesis!==text){
            call.turn.lastHypothesis=text
            watchdog(call.turn,8000)
          }
          if(agent?.prepare && call.duplex && call.turn?.id===e.item_id && !call.turn.started && call.turn.parts.size===1 && call.turn.partialText!==text){
            call.turn.partialText=text
            call.turn.partialAt=Date.now()
          }
          if (!agent && call.duplex && call.turn?.id===e.item_id && !call.turn.started && !call.turn.early &&
              typeof text==='string' && text.length<=500 && /[。！？?!]$/.test(text) &&
              !containsSecret(text) && privateOnly(text) && !call.muted && !call.listening) {
            call.turn.early={text,intent:infer(text)}
          }
          break
        }
        case 'conversation.item.input_audio_transcription.completed':
          if (call.turn && !call.turn.started && call.turn.parts.get(e.item_id) === null) {
            const t = call.turn
            if(e.transcript)record('asrFinal')
            t.parts.set(e.item_id,e.transcript || '')
            // A stop or a new action must stand alone, even after a hesitation.
            if (!agent && call.duplex && t.parts.size>1 && (!privateOnly(e.transcript||'') ||
                /^(?:停|先停|安静|闭嘴|别说|不要说|打开|提醒我|帮我)/.test(e.transcript||'')))
              t.parts=new Map([[e.item_id,e.transcript||'']])
            const segments=[...t.parts.values()]
            if (segments.includes(null)) break
            t.user = segments.every(s=>s.trim()) ? segments.map((s,i)=>
              !agent && call.duplex && i<segments.length-1 ? s.replace(/[。.!！]+$/,'，') : s).join('') : ''
            t.finalAt=Date.now()
            if(t.preparedText){
              record('draftAge',t.finalAt-t.prefetchAt)
              record('draftLength',t.preparedText.length)
              record('finalLength',t.user.length)
            }
            if (!compactSpeech(t.user)) record('empty')
            else {
              watchdog(t,think?36000:18000)
              if(!agent){
                const status=memory.taskControl && !call.listening && taskRequest(t.user)?.kind==='progress'
                const reuse=t.parts.size===1 && t.early?.text===t.user && t.taskRevision===memory.taskRevision?.()
                t.intent=status ? {choice:'reply'} : reuse ? t.early.intent : infer(t.user)
                if (t.stopped && !status) preview(t,t.user)
              }
            }
            clearTimeout(t.timeout)
            // Overlap the pause guard with ASR instead of waiting again after transcription.
            // Give a trailing pause a short merge window. Retrieval runs
            // concurrently. Never route or dispatch a partial utterance.
            const trailing=think && call.duplex && t.user && /[，、,…]$/u.test(t.user)
            if(trailing)preload(t,t.user)
            const guard = agent?(trailing?260:0):/^(?:Companion|助手|伙伴|工作任务|确认执行|帮我|请帮我|打开|帮我打开)[，。！？,.!? ]*$/i.test(t.user)
              ? 630 : /[?？]$/.test(t.user) ? 60 : 150
            const wait = t.stopped ? t.stopped + guard - Date.now() : 0
            const go = () => { if (call.turn === t) respond(t).catch(()=>turnError(t)) }
            if (wait > 0) t.timeout = setTimeout(go,wait)
            else go()
          }
          break
        case 'response.created':
          if (call.abandoned) { call.abandoned--; break }
          if (call.turn?.requested && !call.muted && !call.quiet) { call.active = e.response.id; call.turn.requested = false }
          else if (!call.active) send('response.cancel')
          break
        case 'response.audio.delta':
        case 'response.audio_transcript.delta':
        case 'response.audio_transcript.done':
        case 'response.done': {
          if (!call.active || call.active!==(e.response_id ?? e.response?.id)) break
          const draft=call.turn.preview
          if (!draft) output(e)
          else {
            if (e.type==='response.done') {
              draft.complete=true
              if (e.response.status!=='completed') { discard(call.turn); break }
            }
            draft.events.push(e)
            draft.bytes+=raw.length
            if (draft.events.length>256 || draft.bytes>640000) discard(call.turn)
          }
          break
        }
        case 'error': {
          record('error')
          // A previous answer may still be starting when the next utterance interrupts it.
          // Retry only voice generation, never repeat a side effect.
          const t=call.turn
          if (call.abandoned && /already has an active response/i.test(e.error?.message || '')) {
            call.abandoned--
          } else if (t?.preview && /already has an active response/i.test(e.error?.message || '')) {
            t.requested=false
            discard(t)
          } else if (t?.requested && !t.retried && /already has an active response/i.test(e.error?.message || '')) {
            t.retried=true
            t.requested=false
            send('response.cancel')
            t.timeout=setTimeout(()=>requestReply(t),250)
          } else if (!/no active response|no response in progress/i.test(e.error?.message || '')) fail()
          break
        }
      }
    } catch { fail() }
  })
}
