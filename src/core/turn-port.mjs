// One transient request per utterance. No commands, task handles, or retries.
function send(port,message,onError=()=>{}){
  try{port.send(message,error=>{if(error)onError(error)})}catch(error){onError(error)}
}

export function serveTurns(port,decide){
  const active=new Map()
  function receive(m){
    if(!Number.isSafeInteger(m?.id))return
    const {id}=m
    if(m.kind==='cancel'){
      active.get(id)?.abort()
      active.delete(id)
      return
    }
    if(m.kind!=='turn'||active.has(id))return
    const controller=new AbortController()
    active.set(id,controller)
    function finish(reply){
      if(active.get(id)!==controller)return
      active.delete(id)
      send(port,{kind:'result',id,...reply})
    }
    Promise.resolve().then(()=>decide(m.packet,controller.signal))
      .then(value=>finish({value}),()=>finish({error:true}))
  }
  port.on('message',receive)
  port.once('disconnect',()=>{
    port.off('message',receive)
    for(const c of active.values())c.abort()
    active.clear()
  })
}

export function turnClient(port,timeout=35000){
  let seq=0,closed=false
  const pending=new Map()
  function receive(m){
    if(m?.kind==='result')pending.get(m.id)?.(m.error?Error('conversation unavailable'):null,m.value)
  }
  port.on('message',receive)
  port.once('disconnect',()=>{
    closed=true
    port.off('message',receive)
    for(const finish of pending.values())finish(Error('conversation disconnected'))
  })
  return (packet,signal)=>new Promise((resolve,reject)=>{
    signal?.throwIfAborted()
    if(closed)throw Error('conversation disconnected')
    const id=++seq
    function finish(error,value){
      if(!pending.delete(id))return
      clearTimeout(timer)
      signal?.removeEventListener('abort',cancel)
      if(error)reject(error)
      else resolve(value)
    }
    function cancel(){
      finish(signal?.reason??Error('conversation timeout'))
      send(port,{kind:'cancel',id})
    }
    const timer=setTimeout(cancel,timeout)
    signal?.addEventListener('abort',cancel,{once:true})
    pending.set(id,finish)
    send(port,{kind:'turn',id,packet},finish)
  })
}
