import {activeFact as active,newestFact,reinforce} from '../memory/facts.mjs'
import {randomUUID} from 'node:crypto'
import {containsSecret,MASK} from '../infrastructure/util.mjs'
import {privateOnly} from '../mind/privacy.mjs'
import {workScopes} from './projects.mjs'

// One storage transaction per change. Keep business notes out of every personal
// index (diary, care, reflection, semantic cache), sharing only the ID sequence.
export function noteStore({db,persist,token,remove,grams}){
  return function notes(r,at,expected,batchTurn){
    const [space]=workScopes(r.workSpace)
    if(!space || r.workSpace.length!==1)throw Error('invalid workspace')
    const personal=space==='personal'
    const rows=personal?db.notes:((db.spaces??={})[space]??=[])
    const ref=m=>'memory:'+space+':'+m.id
    if(r.operation==='get'){
      const query=r.query??'',terms=grams(query)
      const ranked=rows.filter(active).map(m=>({m,score:Number(!!query && m.quote.includes(query)) * 1000+
        [...grams(m.quote)].filter(x=>terms.has(x)).length || 0}))
      return {items:ranked.sort((a,b)=>b.score-a.score||newestFact(a.m,b.m)).slice(0,20)
        .map(({m})=>({id:ref(m),at:m.at,value:m.quote,version:token(m)}))}
    }
    const value=batchTurn?r.value:r.value?.trim()
    if(r.operation!=='delete' && (!value||value.length>160||containsSecret(value)||value.includes(MASK)||personal&&!privateOnly(value)))
      return batchTurn?null:{literal:'这条记忆没有保存，请用简短、不含敏感信息的原话。'}
    // A reflection batch owns its transaction and must keep the source turn.
    // The model cannot supply batchTurn, IDs, timestamps or manual flags.
    if(batchTurn){
      if(!personal || r.operation!=='put' || !batchTurn.user.includes(value))throw Error('invalid batch')
      const prior=rows.find(x=>active(x)&&x.quote===value)
      if(prior){reinforce(prior,batchTurn);return prior}
      const entry={id:db.next++,quote:value,at:batchTurn.at,source:batchTurn.id}
      rows.push(entry)
      return entry
    }
    const m=rows.find(x=>active(x)&&ref(x)===r.target)
    if(r.operation==='put'){
      const prior=rows.find(x=>active(x)&&x.quote===value)
      if(prior)return {id:ref(prior),literal:'已经记住了。'}
    }else if(!m || !expected || token(m)!==expected){
      return {literal:'没有核实到同一条记忆，未修改。'}
    }
    const before=structuredClone(db)
    try{
      if(m){
        if(personal)remove(m,at)
        else rows.splice(rows.indexOf(m),1)
      }
      const id=m?.id??db.next++
      if(r.operation!=='delete'){
        const next={id,quote:value,at,manual:true,source:randomUUID(),...(m?.pinned?{pinned:true}:{})}
        if(personal)db.notes.push(next)
        else rows.push(next)
      }
      db.edited=(db.edited||0)+1
      persist()
      return {id:ref({id}),changed:true,literal:({put:'记住了。',update:'记忆已更新。',delete:'这条记忆已移除，原聊天记录仍保留。'})[r.operation]}
    }catch(error){
      for(const key of Object.keys(db))if(!(key in before))delete db[key]
      Object.assign(db,before)
      throw error
    }
  }
}

// A correction may keep the old subject and replace one contiguous span.
// New material must be verbatim from this utterance, not generated context.
function sourced(value,old,input){
  if(input.includes(value))return true
  if(!old)return false
  let start=0,end=0
  while(start<Math.min(value.length,old.length) && value[start]===old[start])start++
  while(end<Math.min(value.length,old.length)-start && value.at(-end-1)===old.at(-end-1))end++
  const inserted=value.slice(start,value.length-end)
  return !!inserted.trim() && input.includes(inserted)
}

// The model only sees note IDs. Versions and write capabilities never cross
// the model boundary and expire at the end of this utterance.
export function memoryTurn(memory,utterance,signal){
  const versions=new Map()
  let read=false,changed=false
  return async r=>{
    signal?.throwIfAborted()
    const [space]=r.workSpace
    if(r.operation==='get'){
      if(read)throw Error('duplicate memory read')
      read=true
      const context=space==='personal'?await memory.voiceRecall?.(r.query||utterance,true):undefined
      signal?.throwIfAborted()
      const result=memory.notes?.(r)??{items:[]}
      const items=result.items.map(({version,...item})=>{
        versions.set(item.id,{version,value:item.value})
        return item
      })
      return {workSpace:[space],items,context}
    }
    const seen=versions.get(r.target)
    const original=seen?.value
    if(changed || !memory.notes || !utterance || r.value && !sourced(r.value,original,utterance) ||
      r.operation!=='put' && !versions.has(r.target))return {literal:'未能核对记忆内容或来源，没有修改。'}
    changed=true
    return memory.notes(r,seen?.version)
  }
}
