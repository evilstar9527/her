// A projection, never another transcript. Deleting a source removes its events.
import {clip,localDate,localStamp,containsSecret,MASK} from '../infrastructure/util.mjs'
const types={relationship:'相处方式',intention:'未来意愿'}
export function continuity(db,daily,reflection){
  const live=()=>db.notes.filter(x=>Object.hasOwn(types,x.kind)&&x.quote&&!containsSecret(x.quote)&&!x.quote.includes(MASK)&&!x.outdated&&!x.muted&&!x.closed)
    .sort((a,b)=>b.at-a.at)
  function context(now){
    const rows=live().filter(x=>x.at<=now && (x.kind!=='intention'||x.pinned||now-x.at<90*86400000))
    const hints=Object.keys(types).flatMap(k=>rows.filter(x=>x.kind===k).slice(0,3)
      .map(x=>[types[k],localStamp(x.at),x.quote]))
    return hints.length?'本人原话，仅在相关时参考。意愿不是承诺、任务或授权。'+JSON.stringify(hints):''
  }
  function events(now){
    const rows=[]
    const push=(at,group,text)=>{if(at>0&&at<=now&&text&&!containsSecret(text)&&!text.includes(MASK))
      rows.push({at,group,text:clip(text,240)})}
    for(const x of live())push(x.at,types[x.kind],x.quote)
    for(const x of reflection.visible())push(x.at,'Companion 的思考',x.idea+' '+x.question)
    for(const x of reflection.planRows())push(x.at,'Companion 的长期计划',x.text)
    if(!db.curiosity.paused)for(const x of db.curiosity.finds)
      if(x.feedback!=='mute')push(x.at,'阅读 · '+x.topic,[x.fact,x.change||x.thought,x.source].filter(Boolean).join(" · "))
    if(!db.growth.paused)for(const x of db.growth.items){
      const h=x.history.at(-1)
      if(h)push(h.at,'成长 · '+x.topic,h.idea)
    }
    return rows.sort((a,b)=>b.at-a.at).slice(0,40)
  }
  function activity(now){
    if(!daily.enabled())return []
    const latest=new Map()
    for(const x of db.activity.rows){
      if(x.end>now || now-x.end>15*60000 || localDate(x.end)!==localDate(now))continue
      if(!latest.has(x.source)||latest.get(x.source).at<x.end)
        latest.set(x.source,{at:x.end,group:'设备抽样',text:x.source+' · '+x.label})
    }
    return [...latest.values()]
  }
  return {events,activity,context}
}

// One owner-visible event stream. Derive on read so a correction, a changed
// receipt or a forget operation also updates every consumer after restart.
export function timeline(s,events,rows,safe){
  const work=s.jobs.filter(x=>!x.active&&x.endedAt&&safe(x.status))
    .map(x=>({at:x.endedAt,group:'工作进展',text:x.status}))
  const phone=s.mobile.recent.filter(r=>safe(r.summary)).map(r=>({
    group:'手机任务 · '+r.app,at:r.at,text:r.summary}))
  const episodes=rows.filter(r=>r.at&&!r.id&&['共同经历','纪念册'].includes(r.group))
  const tasks=s.taskEvents.filter(x=>safe(x.text))
  return [...events,...s.activity,...work,...episodes,...phone,...tasks]
    .filter(r=>r.at>0 && r.at<=s.now)
    .sort((a,b)=>b.at-a.at).slice(0,60)
}
