import {listen} from '../infrastructure/wire.mjs'
import {conversationalMind} from '../mind/dialogue.mjs'

// Readiness is independent of task availability. No inbound task RPCs.
export function conversationService(busy=()=>false){
  let attached=false
  const channel=listen('conversation',{
    ready:()=>true,status:()=>({protocol:1,role:'conversation',pid:process.pid,attached,active:busy()})
  })
  return {attach(value){attached=value},close(){channel.close()}}
}

export function chatOnly(memory){
  const think=memory.voiceMind??conversationalMind()
  const metric=memory.metric??(()=>{})
  return {degraded:true,metrics:{record:metric},memory:{
    ...memory,metric,chatOnly:true,
    voiceMind:(input,io)=>think(input,{...io,chatOnly:true})
  }}
}
