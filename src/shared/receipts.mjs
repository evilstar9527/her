import {deviceObservations,traceId} from '../infrastructure/storage/state.mjs'

// A delayed observation must still match the exact submission and history.
// The device hub never writes the interactive dialog or replays commands.
function merge(entry,turn,obs){
  if(turn.at!==obs.at||turn.trace?.round&&obs.round&&turn.trace.round!==obs.round||
     turn.echoUid&&obs.echoUid&&turn.echoUid!==obs.echoUid||
     ['cancelled','rejected'].includes(turn.delivery)||
     turn.delivery==='consumed'&&(obs.delivery!=='consumed'||turn.phase&&turn.phase!=='running')||
     (turn.trace?.checked??0)>(obs.checked??0)&&obs.delivery!=='consumed'||
     (turn.ackAt??0)>(obs.ackAt??0)&&obs.delivery!=='consumed')return false
  if(turn.delivery===obs.delivery&&turn.phase===obs.phase&&turn.trace?.checked===obs.checked)return false
  if(turn.phase&&!obs.phase)return false
  const {checked,queueState,round,phase,...fields}=obs
  if(turn.delivery!==obs.delivery)turn.answer=({
    consumed:'已在原会话中看到这条消息。',cancelled:'已取消排队。',queued:'已排队，等待原会话取用。',
    rejected:'设备确认未发送，请手动重试。',sent:'设备已确认受理，等待原会话回显。',unknown:'尚未核实回显，请查看原会话。'
  })[obs.delivery]??turn.answer
  Object.assign(turn,fields)
  if(phase)turn.phase=phase
  if(turn.trace)for(const [k,v] of Object.entries({checked,queueState,round,phase}))if(v!=null)turn.trace[k]=v
  const slot=entry.flight?.[turn.key]
  if(slot&&obs.delivery==='consumed'&&obs.echoUid)Object.assign(slot,{uid:obs.echoUid,state:'consumed'})
  if(slot&&['cancelled','rejected'].includes(obs.delivery))delete entry.flight[turn.key]
  return true
}
export function consumeObservations(db,pending=new Set(),save=()=>{}){
  const rows=deviceObservations()
  if(!rows.length)return
  const index=new Map(rows.map(x=>[x.trace,JSON.parse(x.data)]))
  for(const entry of db.rows??[]){
    if(pending.has(entry.id)||!entry.flight)continue
    let changed=false
    for(const turn of entry.turns){
      if(!turn.delivery)continue
      const obs=index.get(traceId(db.epoch,entry.id,turn.key))
      if(obs&&merge(entry,turn,obs))changed=true
    }
    if(changed)save(entry)
  }
}
