import {consumeObservations} from '../shared/receipts.mjs'
import {deviceDeliveries,dialogRevision,publishObservations,traceId} from '../infrastructure/storage/state.mjs'

export function observer(){
  let db,revision
  const originals=new WeakMap()
  function fields(t){
    const {at,delivery,phase,echoUid,observedAt,ackAt}=t
    const {checked,queueState,round}=t.trace??{}
    return {at,delivery,phase,echoUid,observedAt,ackAt,checked,queueState,round}
  }
  return {
    owns:id=>!id.startsWith('work:'),
    load(){
      const next=dialogRevision()
      if(!db||next!==revision){
        revision=next
        db=deviceDeliveries()
        consumeObservations(db)
        for(const entry of db.rows??[])for(const t of entry.turns)originals.set(t,JSON.stringify(fields(t)))
      }
      return db
    },
    save(entry){
      if(!db)return
      const rows=[]
      for(const t of entry.turns){
        if(!t.delivery||JSON.stringify(fields(t))===originals.get(t))continue
        rows.push({trace:traceId(db.epoch,entry.id,t.key),at:t.at,data:fields(t)})
      }
      if(rows.length&&!publishObservations(revision,db.epoch,rows))db=null
    }
  }
}
