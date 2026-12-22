// The conversation keeps a live view for synchronous voice callbacks. Memory
// consolidation may run while the gateway is stopped. Never replace a newer
// version with a pre-inference snapshot.
import {isDeepStrictEqual as equal} from 'node:util'
import {memoryDocument,commitMemory} from '../infrastructure/storage/state.mjs'
import {exportFile} from '../infrastructure/util.mjs'

export function changedFields(base,local,head){
  const result={...head}
  if(base.fence!==head.fence||base.fence!==local.fence)throw Error('memory epoch changed')
  for(const key of new Set([...Object.keys(base),...Object.keys(local)])){
    if(equal(base[key],local[key]))continue
    if(!equal(base[key],head[key])&&!equal(local[key],head[key]))throw Error('memory revision conflict')
    if(Object.hasOwn(local,key))result[key]=local[key]
    else delete result[key]
  }
  return result
}

export function projection(file,restore,background){
  let current=memoryDocument()
  const db=current.value
  if(!db)throw Error('uninitialized memory')
  let base=structuredClone(db)
  function update(doc){
    restore(db,doc.value)
    current=doc
    base=structuredClone(db)
  }
  function refresh(){
    const doc=memoryDocument(current.revision)
    if(doc)update(doc)
    return db
  }
  function persist(){
    try{
      // Idle consolidation never takes a writer lock or advances the revision.
      if(background&&equal(base,db)){
        if(memoryDocument(current.revision))throw Object.assign(Error('memory revision conflict'),{category:'conflict'})
        return
      }
      // Merge disjoint foreground edits outside the SQLite lock. Only the
      // revision-checked store can commit. A competing write forces a re-read.
      let saved
      for(let attempt=0;;attempt++){
        const head=background?null:memoryDocument(current.revision)
        const value=head?changedFields(base,db,head.value):db
        try{saved=commitMemory(head?.revision??current.revision,value);break}
        catch(e){if(background||attempt>=2||e.category!=='conflict')throw e}
      }
      update(saved)
      try{exportFile(file,JSON.stringify(saved.value),0o600)}catch{console.error('memory export unavailable')}
    }catch(err){
      update(memoryDocument())
      throw err
    }
  }
  return {db,refresh,persist}
}
