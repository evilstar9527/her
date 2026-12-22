import {createHash} from 'node:crypto'

// The journal owns committed messages. Only snapshots can advance the
// cursor. A preview is replaceable and scoped to the last committed event.
export async function sessionEvents(res,memory,id,initial){
  const controller=new AbortController(),{signal}=controller
  let last,tail,dirty=false,reading=false,draft,refreshTimer,heartbeat,safety
  const stop=()=>{
    controller.abort()
    clearTimeout(refreshTimer)
    clearInterval(heartbeat)
    clearInterval(safety)
    if(!res.writableEnded)res.end()
  }
  if(res.destroyed)return
  res.on('close',stop)
  res.on('error',stop)
  res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-store, no-transform','X-Accel-Buffering':'no'})
  function write(s){
    if(!signal.aborted&&!res.write(s)&&res.writableLength>2<<20)stop()
  }
  function snapshot(value){
    const stream=value?.stream
    if(!value?.task||value.task.id!==id||!stream||stream.unavailable||stream.missing)return stop()
    const json=JSON.stringify(value)
    const hash=createHash('sha256').update(json).digest('hex')
    if(hash!==last){
      last=hash
      tail=stream.events.at(-1)?.uid
      draft=undefined
      write('event: snapshot\ndata: '+json+'\n\n')
    }
  }
  async function refresh(){
    if(reading||signal.aborted)return
    reading=true
    try{
      do{
        dirty=false
        const data=await memory.taskDetail(id)
        if(!signal.aborted)snapshot(data)
      }while(dirty&&!signal.aborted)
    }catch{stop()}finally{reading=false}
  }
  function notify(e){
    if(signal.aborted)return
    if(e.changed){
      dirty=true
      if(!reading&&!refreshTimer)refreshTimer=setTimeout(()=>{refreshTimer=null;refresh()},70)
    }else if(e.after===tail&&typeof e.text==='string'&&e.text!==draft){
      draft=e.text
      write('event: preview\ndata: '+JSON.stringify({after:tail,text:draft})+'\n\n')
    }
  }
  try{
    snapshot(initial)
    if(signal.aborted)return
    heartbeat=setInterval(()=>write(': keepalive\n\n'),8000)
    safety=setInterval(refresh,20000)
    await memory.nodes.watch(id,tail,notify,signal)
  }finally{stop()}
}
