import {localStamp} from '../infrastructure/util.mjs'
import {readFolo} from '../tools/reading/folo.mjs'

// The read set belongs to one utterance. Only a reference actually shown to
// the model can select a reminder, and the store checks its revision under lock.
export function reminderTurn(memory,{key,utterance}){
  const versions=new Map()
  return function reminder(r){
    if(r.operation==='list'){
      const items=(memory.reminders?.()||[]).map(({id,at,title,rev})=>{
        const ref='reminder:'+id
        versions.set(ref,{id,rev})
        return {id:ref,at:localStamp(at),title}
      })
      return {items}
    }
    if(r.operation==='add'){
      if(!key || !utterance?.includes(r.title))return {literal:'请说一下具体要提醒的事项。'}
      const literal=memory.voiceReminder?.(key,r.at,r.title)||'提醒服务不可用。'
      const item=memory.reminders?.().find(x=>x.title===r.title && localStamp(x.at)===r.at)
      return {literal,changed:!!item}
    }
    const seen=versions.get(r.target)
    versions.clear()
    if(!seen || !memory.changeReminder)return {literal:'没有核对到对应提醒，没有修改。'}
    const literal=memory.changeReminder({...seen,action:r.operation,at:r.at})
    const latest=memory.reminders?.().find(x=>x.id===seen.id)
    const changed=r.operation==='cancel'?!latest:latest?.rev===seen.rev+1 && localStamp(latest.at)===r.at
    return {literal,changed}
  }
}

export function personalTools({memory,core,feed=readFolo}){
  return {
    async folo(r,{utterance,signal}){
      const literal=await feed(utterance,signal,undefined,{unread:!!r.unread,count:!!r.count})
      return {literal}
    },
    async follow(r,{key,utterance,signal}){
      const run=core.jobs.reference(utterance,{semantic:true,follow:r.act?'act':'discuss'})
      return run?run(key,signal):{literal:'你想接着哪一件工作继续？'}
    },
    send(r,{key,utterance}){
      return core.watch(core.jobs.draft(key,utterance,null,true))
    },
    reminder(r,env){
      return (env.reminders??reminderTurn(memory,env))(r)
    }
  }
}
