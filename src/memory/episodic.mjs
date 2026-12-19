import {clip,localStamp} from '../infrastructure/util.mjs'
const hour=3600000
// Rebuild short excerpts from the same live turns on every read. No saved
// summary can outlive a correction. Keep the opening, topic and last exchange.
export function episodes(rows,now){
  const groups=[]
  for(const row of rows){
    if(now-row.at>7*24*hour || !row.reply || row.uncertainName || row.user.includes('转写存疑'))continue
    const last=groups.at(-1)
    if(!last || last.length>=8 || row.at-last.at(-1).at>30*60000)groups.push([row])
    else last.push(row)
  }
  return groups.slice(-5).map(group=>{
    const topic=group.reduce((a,b)=>a.user.length>=b.user.length?a:b)
    const end=group.at(-1)
    return {from:localStamp(group[0].at),to:localStamp(end.at),
      user:[...new Set([group[0],topic,end])].map(t=>clip(t.user,80)),companion:clip(end.reply,100)}
  })
}
