import {split} from '../infrastructure/wire.mjs'
import {fork} from 'node:child_process'
import {setTimeout as delay} from 'node:timers/promises'
import {decideTurn} from '../mind/decision.mjs'
import {serveTurns} from './turn-port.mjs'

// launchd owns this process. Replacing a failed backend never replays turns.
export async function serveConversation({entry=new URL('./execution-host.mjs',import.meta.url),decide=decideTurn}={}){
  const shutdown=new AbortController()
  let child,failures=0
  function stop(){
    shutdown.abort()
    child?.kill('SIGTERM')
  }
  const signals=['SIGINT','SIGTERM','SIGHUP']
  for(const s of signals)process.on(s,stop)
  try{
    while(!shutdown.signal.aborted){
      const started=Date.now()
      child=fork(entry,['her','chat'],{execArgv:[],serialization:'advanced',stdio:['ignore','inherit','inherit','ipc']})
      serveTurns(child,decide)
      const code=await new Promise((resolve,reject)=>{
        child.once('error',reject)
        child.once('exit',resolve)
      })
      child=null
      if(shutdown.signal.aborted||code===0)return 0
      // Let systemd replace the whole foreground unit after the adapter
      // dies, including its private socket directory. Neither sibling stops.
      if(split)return 1
      if(Date.now()-started>60000)failures=0
      if(++failures>3)return 1
      console.error('her: execution process exited, restarting')
      await delay(500*2**(failures-1),null,{signal:shutdown.signal}).catch(()=>{})
    }
    return 0
  }finally{
    for(const s of signals)process.off(s,stop)
  }
}
