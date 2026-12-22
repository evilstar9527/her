import {setTimeout as delay} from 'node:timers/promises'
import {privateOnly} from '../../mind/privacy.mjs'

// Audio generation, streaming and playback acknowledgement share one turn identity.
export function playback({call,compactSpeech,memory,cloud,record,render,send,silence,first,phone,fail,schedule,think,stale,
    notices,agent,unheard,core}){
  function rememberSpeech(text) {
    call.lastReply=text.slice(-400)
    call.recentSpeech=compactSpeech(text).slice(-600)
    call.echoUntil=Date.now()+3500
  }
  async function* nativeFrames(t,text,signal) {
    // An automatic reply can only be replaced once. A later announcement
    // (or a retry before any audio) needs its own speech event on this call.
    let started=false
    for (const id of t.notice ? [null] : [t.id,null]) {
      signal.throwIfAborted()
      if (call.closed || call.turn!==t || (t.dialogue && t.epoch!==memory.memoryEpoch?.())) return
      try {
        const stream=cloud.replace(id,text,signal)
        if (!stream) continue
        for await (const chunk of stream) {
          if (!chunk.length) continue
          if (!started && t.dialogue) record('nativeRecall')
          started=true
          for (let i=0;i<chunk.length;i+=4800) yield chunk.subarray(i,Math.min(chunk.length,i+4800))
        }
        if (started) return
      } catch (error) {
        if (started || signal.aborted) throw error
      }
    }
  }
  async function literal(t,result) {
    const signal=(t.abort??=new AbortController()).signal
    const start=Date.now()
    const pcm=call.duplex && cloud.replace ? nativeFrames(t,result.literal,signal) : await render(result.literal,signal)
    let sent=0,begin
    if (call.duplex && !t.notice && !t.dialogue) send('response.cancel')
    t.local=true
    t.playedAction=result.played
    for await (const frame of Buffer.isBuffer(pcm)?[pcm]:pcm) {
      // Keep only a short lead in the phone queue so clear never trails a whole reply.
      if (sent) {
        const wait=begin+sent/48-Date.now()-240
        if (wait>0) await delay(wait,null,{signal})
      }
      if (call.closed || call.turn!==t || signal.aborted) return
      if ((t.dialogue||t.notice) && t.epoch!==memory.memoryEpoch?.()) return silence()
      if (!sent) {
        begin=Date.now()
        record('synthesis',begin-start)
        first(t)
        result.started?.()
        if(t.chatting&&!t.notice&&!t.privateAction&&!result.privatePreview&&t.user){
          // A spoken turn stays paired even if interrupted before commit.
          // Background announcements cannot replace the conversational focus.
          t.exchange={id:t.key,at:t.at,user:t.user.slice(-400),inferredTranscript:t.spokenUser,answer:result.literal.slice(0,480),played:false}
          if(memory.speaking)memory.speaking(t.exchange,t.epoch)
          else call.dialogue=[...(call.dialogue??[]),t.exchange].slice(-3)
        }
        const before=call.lastReply
        rememberSpeech(result.literal)
        if(t.notice)call.lastReply=before
        else if(result.privatePreview)call.lastReply=''
      }
      phone.send(frame)
      sent+=frame.length
    }
    if (call.closed || call.turn!==t || signal.aborted) return
    if (!sent) throw Error('empty speech')
    t.done=true
    phone.send('end:'+t.seq)
  }
  function output(e) {
    if (call.turn.dialogue && call.turn.epoch!==memory.memoryEpoch?.()) return silence()
    switch (e.type) {
      case 'response.audio.delta':
        if (phone.bufferedAmount > 480000) return fail()
        first(call.turn)
        call.turn.replyAt??=Date.now()
        phone.send(Buffer.from(e.delta,'base64'))
        break
      case 'response.audio_transcript.delta':
        call.turn.partial=(call.turn.partial || '')+e.delta
        rememberSpeech(call.turn.partial)
        if (/(.{8,100})\1$|(.{3,7})\2\2$/.test(call.recentSpeech)) silence()
        break
      case 'response.audio_transcript.done':
        call.turn.reply=e.transcript || ''
        rememberSpeech(call.turn.reply)
        break
      case 'response.done':
        call.active=null
        if (e.response.status!=='completed' || (call.duplex && !call.turn.first)) { record('error'); phone.send('clear'); call.turn=null; schedule(); break }
        call.turn.done=true
        phone.send('end:'+call.turn.seq)
        break
    }
  }
  function requestReply(t) {
    if (call.turn!==t || call.closed) return
    t.requested=true
    send('response.create',{response:t.response})
  }
  function commit() {
    if (!call.turn?.played) return
    clearTimeout(call.watch)
    record('played')
    const refresh=!think && call.duplex && (call.turn.local || stale())
    call.echoUntil=Date.now()+2500
    call.floorReleased=Date.now()
    call.lastWasNotice=!!call.turn.notice
    if (call.turn.notice) notices.shift()
    if (call.turn.dialogue && call.turn.epoch!==memory.memoryEpoch?.()) return silence()
    if(call.turn.exchange)call.turn.exchange.played=true
    call.turn.playedAction?.()
    if (!call.turn.local && !call.turn.privateAction && call.turn.reply && call.turn.user && (agent || privateOnly(call.turn.user)))
      memory.saveVoice(call.turn.key, call.turn.user, call.turn.reply,call.turn.at,call.turn.replyAt||Date.now())
    if(call.turn.dialogue && !call.turn.privateAction){unheard.length=0;core.remember([])}
    call.turn = null
    if (refresh && memory.voiceRevision) cloud.refresh?.()
    schedule()
  }
  return {literal,output,requestReply,commit,rememberSpeech}
}
