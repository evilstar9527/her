// Independent signals: verification frequency decays, LRU evicts by last
// actual use. Reading a hint never renews either signal.
const day=86400000
export function strength(row,now){
  if(!row || now-row.at>=90*day)return 0
  const weight=Number.isFinite(row.weight)?row.weight:Math.min(4,row.uses??1)
  return weight*2**(-Math.max(0,now-row.at)/(14*day))
}
export function reinforce(row,now){
  return {at:now,weight:Math.min(32,strength(row,now)+1),uses:(row?.uses||0)+1}
}
export function retain(rows,perApp=64,total=512){
  const sizes=new Map()
  return rows.slice().reverse().sort((a,b)=>Number(!!b.uses)-Number(!!a.uses)||b.at-a.at)
    .filter(r=>{
      const n=sizes.get(r.app)||0
      sizes.set(r.app,n+1)
      return n<perApp
    }).slice(0,total).reverse()
}
