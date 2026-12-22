import {clip,localDate} from '../infrastructure/util.mjs'

export function homeView(s,items,events,joined,paused,safe,last){
  const tasks=items.filter(t=>!t.readOnly)
  const cards={}
  for(const group of ['running','attention']){
    const matches=tasks.filter(t=>t.group===group&&(group!=='attention'||
      ['approval','paused','blocked'].includes(t.state)||s.now-(t.endedAt??t.at)<86400000))
    const row=matches[0]
    if(!row)continue
    const title=[row.title,row.app,row.goal].find(safe)
    cards[group]={count:matches.length,id:row.id,title:title?clip(title,54):undefined}
  }
  const latest=events.find(e=>e.group.startsWith('阅读')||e.group.startsWith('Companion'))?.group
  return {active:s.counts.running,latest,paused,...cards,
    ...(last?{conversation:{day:localDate(last.at),title:clip(last.user,54)}}:{}),
    discovery:joined?.reading?.topic,
    today:localDate(s.now)}
}
