import {EventEmitter} from 'node:events'

// Keep the original relay, budget clock and job subscriptions during a short
// transport outage. A replacement socket must come from the same allowed peer.
export function callLink(id,initial,grace=25000) {
  const link=new EventEmitter()
  let socket, timer, closed=false
  function finish(code) {
    if(closed)return
    closed=true
    clearTimeout(timer)
    socket=null
    link.emit('close',code)
  }
  function offline(){
    socket=null
    timer=setTimeout(()=>finish(1006),grace)
    link.emit('offline')
  }
  function attach(next){
    socket=next
    next.on('message',(...args)=>{if(socket===next)link.emit('message',...args)})
    next.once('close',code=>{
      if(socket!==next)return
      if(code===1006)offline()
      else finish(code)
    })
  }
  link.resume=(key,next)=>{
    if(closed || !key || key!==id)return false
    if(socket){
      const old=socket
      offline()
      old.terminate()
    }
    clearTimeout(timer)
    attach(next)
    link.emit('online')
    return true
  }
  Object.defineProperties(link,{
    connected:{get:()=>!!socket},
    readyState:{get:()=>closed?3:1},
    bufferedAmount:{get:()=>socket?.bufferedAmount||0}
  })
  link.send=data=>socket?.send(data)
  link.close=(code,reason)=>{socket?.close(code,reason);finish(code)}
  link.terminate=()=>{const old=socket;finish(1006);old?.terminate()}
  attach(initial)
  return link
}
