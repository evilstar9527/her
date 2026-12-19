import {EventEmitter} from 'node:events'

// One phone call may span several model connections. Never replay microphone frames or commands.
export function upstream(initial, connect, delays=[200,800,1600,3200,5000,8000]) {
  const bus=new EventEmitter()
  let buffer, current, closed=false, retry, attempts=0
  function attach(socket) {
    if (closed) { socket.on('error',()=>{}); socket.terminate(); return }
    current=socket
    const lost=()=>{
      if (closed || current!==socket) return
      current=null
      buffer=null
      bus.emit('reconnecting')
      socket.terminate()
      schedule()
    }
    bus.recover=lost
    socket.on('error',lost).on('close',lost)
    socket.on('message',data=>{ if (closed || current!==socket) return
      // Budget retries per outage, not per call. Only a completed handshake
      // proves the new provider session is usable.
      let type
      try { type=JSON.parse(data).type } catch { lost(); return }
      if (type==='session.updated') attempts=0
      if (buffer && type==='session.updated') {
        const frames=buffer
        buffer=null
        for (const frame of frames) socket.send(frame)
        bus.emit('refreshed',data)
        return
      }
      bus.emit('message',data) })
  }
  function schedule() {
    if (closed) return
    if (attempts>=delays.length) { bus.emit('close'); return }
    retry=setTimeout(()=>Promise.resolve().then(connect).then(attach,schedule),delays[attempts++])
  }
  // Rotate only between turns. Buffer fresh microphone frames, never replay old commands.
  bus.refresh=()=>{
    if (closed || buffer || !current) return
    const old=current
    current=null
    old.terminate()
    buffer=[]
    Promise.resolve().then(connect).then(attach,()=>{
      buffer=null
      if (!closed) { bus.emit('reconnecting'); schedule() }
    })
  }
  Object.defineProperty(bus,'refreshing',{get:()=>!!buffer})
  bus.replace=(id,text,signal)=>current?.replace?.(id,text,signal)
  bus.send=data=>{
    if (buffer) {
      // A partial command could lose its negation. Discard the entire
      // unfinished utterance and reset the provider on overflow.
      if (buffer.length>=320) { buffer.length=0; bus.recover(); return }
      if (JSON.parse(data).type==='input_audio_buffer.append') buffer.push(data)
      return
    }
    if (current?.readyState===1) current.send(data) }
  Object.defineProperty(bus,'bufferedAmount',{get:()=>current?.bufferedAmount||0})
  bus.terminate=()=>{ closed=true;clearTimeout(retry);current?.terminate() }
  attach(initial)
  return bus
}
