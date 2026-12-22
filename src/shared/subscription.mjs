import {request} from '../infrastructure/wire.mjs'

// Reopen a read subscription only. Commands never survive a connection.
export function subscribe(role,method,onEvent,onClose){
  const controller=new AbortController()
  let delay=200,timer
  async function connect(){
    let send
    try{
      await request(role,method,[],{signal:controller.signal,ms:86400000,
        connected:write=>{send=write},event:value=>{delay=200;onEvent(value,send)}})
    }catch{}finally{
      onClose()
      if(!controller.signal.aborted){
        timer=setTimeout(connect,delay).unref()
        delay=Math.min(5000,delay*2)
      }
    }
  }
  void connect()
  return ()=>{clearTimeout(timer);controller.abort()}
}
