import {taskSnapshot,indexSteps as index,admitSteps,foldTasks,pendingSteps,auditTasks} from '../infrastructure/storage/state.mjs'
import {exportFile} from '../infrastructure/util.mjs'

// Keep the comparison image immutable even for imported rows and nested plans.
const encode=entries=>new Map([...entries].map(([key,row])=>[key,JSON.stringify(row)]))

// Preserve live object references held by an in-flight call. A late reply
// cannot replace a newer cancellation, nor drop another service's new steps.
export function taskLedger(file){
  const writer=process.env.HER_SERVICE_ROLE==='execution'
  const snapshot=taskSnapshot()
  let {version}=snapshot
  let base=encode(index(snapshot.rows))
  function merge(rows){
    const fresh=taskSnapshot(version)
    if(!fresh)return rows
    const local=index(rows),head=index(fresh.rows),before=encode(head)
    for(const [key,row] of local){
      const old=base.get(key),remote=head.get(key)
      if(!old&&!remote){head.set(key,row);continue}
      if(!remote)continue
      if(old!==before.get(key)){
        for(const field of Object.keys(row))delete row[field]
        Object.assign(row,remote)
      }
      head.set(key,row)
    }
    for(const key of base.keys())if(!local.has(key)&&base.get(key)===before.get(key))head.delete(key)
    base=before
    version=fresh.version
    return [...head.values()]
  }
  function commit(rows){
    const next=index(rows),after=encode(next),changes=[]
    if(next.size!==rows.length)throw Error('duplicate task step')
    for(const [key,row] of next)if(base.get(key)!==after.get(key))changes.push([key,row])
    for(const key of base.keys())if(!next.has(key))changes.push([key,null])
    if(!changes.length)return
    if(writer){
      version=foldTasks(version,rows)
      try{exportFile(file,JSON.stringify(rows),0o600)}catch{console.error('task export unavailable')}
    }else version=admitSteps(version,changes)
    base=after
  }
  function drain(){
    if(!writer||!pendingSteps())return
    foldTasks()
    try{exportFile(file,JSON.stringify(taskSnapshot().rows),0o600)}catch{console.error('task export unavailable')}
  }
  return {initial:snapshot.rows,merge,commit,drain,writer,audit:rows=>auditTasks(version,rows)}
}
