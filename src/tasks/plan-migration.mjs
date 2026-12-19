import {localStamp} from '../infrastructure/util.mjs'

// Convert in place only during startup. Old receipts remain historical facts,
// never executable requests. The caller atomically saves the whole snapshot.
export function migratePlans(db){
  let changed=false
  for(const p of db.rows){
    if(!Object.hasOwn(p,'watchDays'))continue
    if(p.child)continue // reconcile a pre-upgrade dispatch before conversion
    if(!Number.isInteger(p.watchDays)||!Array.isArray(p.reports))throw Error('invalid legacy plan')
    const end=localStamp(p.created+(p.watchDays-1)*86400000).slice(0,10)
    p.schedule={until:end,interval:'每日',days:p.watchDays}
    p.checkpoints=p.reports.map(({date,report})=>({date,result:report}))
    delete p.watchDays
    delete p.reports
    changed=true
  }
  return changed
}
