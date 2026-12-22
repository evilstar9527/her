// The checkpoint lives in SQLite. Restarting either sibling must not reset the
// batch cursor, repeat a journal entry, or require the phone to be connected.
import {join} from 'node:path'
import {STATE_DIR,BRAIN} from '../infrastructure/config.mjs'
import {readJSON,writeFileAtomic} from '../infrastructure/util.mjs'
import {memoryDocument,historyTail} from '../infrastructure/storage/state.mjs'
import {planContext} from './planning.mjs'
import {privateMemory} from './store.mjs'
import {voiceProjection} from './voice-evidence.mjs'
import {handoff} from './work-context.mjs'
import {embed} from './semantic.mjs'
import {isolatedWorkers} from '../tasks/supervisor.mjs'

// Metadata only. Do not classify, edit, merge or discard a note.
export function memoryClasses(notes){
  const counts={manual:0,care:0,learned:0,outdated:0}
  for(const n of notes)counts[n.outdated?'outdated':n.manual?'manual':n.care?'care':'learned']++
  return counts
}
export function noteQuality(notes,corrections){
  const seen=new Set()
  let repeated=0,empty=0
  for(const note of notes){
    if(note.outdated)continue
    const text=note.quote?.trim()
    if(!text)empty++
    else if(seen.has(text))repeated++
    else seen.add(text)
  }
  const counts={distinct:seen.size,repeated,empty}
  if(corrections){
    const prior=new Set(Object.values(corrections).flatMap(rows=>rows.map(r=>r.text?.trim())).filter(Boolean))
    counts.reappeared=[...prior].filter(text=>seen.has(text)).length
    counts.pinned=notes.filter(n=>n.pinned&&!n.outdated).length
  }
  return counts
}
export function memoryService({schedule=true}={}){
  const workers=isolatedWorkers({idleMs:90000})
  const dir=join(STATE_DIR,'private'),health=join(STATE_DIR,'voice/memory-health.json')
  let check=readJSON(health,{next:0,failures:0}),running,closed=false
  async function consolidate(now){
    const project=voiceProjection(dir)
    const turns=historyTail(join(dir,'conversation.jsonl'),1000).map(x=>project(JSON.parse(x)))
    const memory=privateMemory({dir,root:BRAIN,turns,parse:workers.reflect,background:true})
    const before=memory.version()[3]
    await memory.reflect(now)
    await memory.diary.review(now)
    return {...memory.backlog(),advanced:memory.version()[3]!==before}
  }
  function tick(){
    if(closed||running||Date.now()<check.next)return running
    const now=Date.now()
    running=consolidate(now).then(({count,oldest,advanced})=>{
      let quality
      try{const doc=memoryDocument().value;quality={...noteQuality(doc.notes,doc.corrections??{}),classes:memoryClasses(doc.notes)}}catch{}
      check={count,oldest,quality,conflicts:check.conflicts??0,
        stalled:count&&!advanced?(check.stalled??0)+1:0,
        advancedAt:advanced?Date.now():check.advancedAt,next:Date.now()+(count?30000:120000),lastOK:Date.now(),failures:0}
    },err=>{
      const conflict=err?.category==='conflict'
      const failures=conflict?check.failures:(check.failures??0)+1
      check={...check,conflicts:(check.conflicts??0)+Number(conflict),failures,lastFailure:Date.now(),reason:err?.category??'memory',
        next:Date.now()+(conflict?5000:Math.min(3600000,120000*2**Math.min(5,failures-1)))}
    }).finally(()=>{
      running=null
      try{writeFileAtomic(health,JSON.stringify(check),0o600)}catch{console.error('memory health unavailable')}
    })
    return running
  }
  const timer=schedule?setInterval(tick,5000):null
  if(schedule)tick()
  const methods={
    status:()=>({protocol:1,pid:process.pid,active:!!running,check,workers:workers.stats()}),
    planContext:([input,tasks])=>planContext(dir,input,tasks,workers.reflect),
    summary:([text,opts])=>workers.summary(text,opts),
    reflect:([text,opts],{signal})=>workers.background('explore',()=>workers.reflect(text,{...opts,signal})),
    embed:async([texts])=>(await embed(texts)).map(row=>Buffer.from(row.buffer,row.byteOffset,row.byteLength).toString('base64')),
    handoff:([s])=>handoff(s,{askFn:workers.summary})
  }
  return {methods,close(){closed=true;clearInterval(timer);workers.close()}}
}
