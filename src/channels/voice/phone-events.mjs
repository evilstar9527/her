import {randomUUID} from 'node:crypto'
import {containsSecret,MASK} from '../../infrastructure/util.mjs'
import {speechPause} from './barge.mjs'

// Phone input, capability negotiation and reconnect events.
export function bindPhone({phone,camera,call,record,silence,schedule,memory,enqueue,core,
    jobs,commit,turnError,fail,agent,anticipate,cloud,barge,interrupt,send,wechat}){
  // Keep background reads separate from the live utterance and speech queue.
  const pendingReads=new Map()
  function readInbox({app=''}) {
    if(call.closed||call.muted||!call.inboxClient||/[\p{C}:]/u.test(app))return {status:'blocked'}
    const id=randomUUID()
    return new Promise(resolve=>{
      const timer=setTimeout(()=>finish(),5000)
      function finish(content){
        clearTimeout(timer)
        pendingReads.delete(id)
        resolve(safePreview(content)?{items:[{text:content}]}:{status:'blocked'})
      }
      pendingReads.set(id,finish)
      phone.send('inbox:'+id+':'+app)
    })
  }
  const safePreview=content=>content&&content.length<=100&&!/[<>@\p{C}]|https?:|\d{4}|确认执行|确认发送|验证码|密码/u.test(content)&&
    !containsSecret(content)&&!content.includes(MASK)

  phone.on('message', (data, binary) => {
    if (!binary) {
      if(String(data).startsWith('photo:'))return camera.receive(String(data))
      if (String(data)==='meter:v1') call.meter=true
      if (call.meter && call.turn?.first && !call.turn.audible && String(data)==='audible:'+call.turn.seq) {
        call.turn.audible=true
        if(call.turn.requestAt)record('resultAudible',Date.now()-call.turn.requestAt)
        else {
          record('audible',Date.now()-call.turn.finalAt)
          if(call.turn.parallel)record('parallelAudible',Date.now()-call.turn.finalAt)
        }
      }
      if (String(data)==='quiet') { call.muted=true; silence(); return }
      if (String(data)==='resume') { call.muted=false; call.quiet=false; phone.send('resume'); schedule(); return }
      if(String(data)==='inbox:v1'){call.inboxClient=true;memory.liveTools?.set('inbox',readInbox);return}
      if(pendingReads.size&&String(data).startsWith('inbox-result:')){
        const id=String(data).split(':',2)[1]
        if(pendingReads.has(id)){
          pendingReads.get(id)(call.muted?null:String(data).slice(('inbox-result:'+id+':').length))
          return
        }
      }
      if(call.inboxId && String(data).startsWith('inbox-result:'+call.inboxId+':')){
        const content=String(data).slice(('inbox-result:'+call.inboxId+':').length)
        call.inboxId=null
        if(!call.muted && !call.quiet){
          const safe=safePreview(content)
          enqueue({privatePreview:true,literal:safe?content:'有一条通知含有隐私信息，我就不念了。'})
        }
        return
      }
      if (String(data)==='screen:v1') call.screenClient=1
      if (String(data)==='screen:v2') call.screenClient=2
      if (String(data)==='screen:v3') call.screenClient=3
      if (String(data)==='screen:v4') call.screenClient=4
      if (String(data)==='screen:v5') call.screenClient=5
      if (String(data)==='screen:v6') call.screenClient=6
      if (String(data)==='self-check:v1') call.selfCheckClient=true
      const report=/^screen-(verified|moved|result):([^:]+)/.exec(String(data))
      if(report){
        if(core.event?.(String(data)) && report[1]==='result' && /^[a-f0-9-]{36}$/.test(report[2]))
          phone.send('receipt:'+report[2])
        return
      }
      if (String(data)==='actions:v1') call.actionClient=true
      if (String(data)==='food:v1') call.foodClient=true
      if (['route:headset','route:phone'].includes(String(data))) memory.route?.(String(data).slice(6))
      if (String(data)==='route:headset' || String(data)==='route:phone') {
        call.headset=String(data)==='route:headset'
        jobs.route(call.headset)
      }
      if (call.turn && String(data) === 'played:'+call.turn.seq && call.turn.done) {
        call.turn.played = true
        const t=call.turn
        try { commit() } catch { turnError(t) }
      }
      return
    }
    if (!call.ready) return
    if (data.length) call.last=Date.now() // A quiet microphone still sends live PCM.
    if (data.length % 2 || data.length > 6400) return fail()
    if(data.length && !call.receivedAudio){call.receivedAudio=true;record('micFirst')}
    if(agent?.prepare && call.duplex && call.turn && !call.turn.started){
      const paused=(call.turn.detectPause??=speechPause(memory.thread?140:220))(data)
      const t=call.turn
      if(paused && t.partialText && (!memory.thread||Date.now()-t.partialAt>=70))void anticipate(t,t.partialText)
    }
    if (cloud.bufferedAmount > 64000) return cloud.recover ? cloud.recover() : fail()
    if (call.duplex && call.headset && !call.muted && barge(data,!!(call.turn?.first || call.turn?.dialogue))) {
      const cutAt=performance.now()
      call.dirty=true
      record('interrupt')
      record('headsetCut')
      interrupt()
      call.turn=null
      phone.send('clear')
      record('clearSent',performance.now()-cutAt)
      schedule()
    }
    send('input_audio_buffer.append', { audio: data.toString('base64') })
  })
  phone.on('offline',()=>{
    camera.reset()
    call.planning=null
    wechat.clear();call.inboxId=null
    clearTimeout(call.watch)
    clearTimeout(call.timer)
    call.timer=null
    interrupt()
    call.turn=null
    call.headset=false
    jobs.route(false)
    memory.route?.('call')
  })
  phone.on('online',()=>{
    call.last=Date.now()
    record('reconnect')
    if(call.ready){
      cloud.refresh?.()
      phone.send('ready')
      schedule()
    }
  })
  return ()=>{
    if(memory.liveTools?.get('inbox')===readInbox)memory.liveTools.delete('inbox')
    for(const finish of pendingReads.values())finish()
  }
}
