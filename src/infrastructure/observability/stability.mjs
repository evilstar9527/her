import {join} from 'node:path'
import {STATE_DIR} from '../config.mjs'
import {readJSON,writeFileAtomic} from '../util.mjs'

// Per-owner, bounded UTC counters. Never store session IDs or payloads.
const day=86400000
const bins=[10,25,50,100,250,500,1000,2000,5000,10000,30000,60000,120000,300000,900000,3600000,86400000]
export function stability(owner,{clock=Date.now,dir=join(STATE_DIR,'voice')}={}){
  const file=join(dir,owner+'-stability.json')
  let rows=[],dirty=false,last=0,errors=0
  try{const saved=readJSON(file,[]);if(Array.isArray(saved))rows=saved.filter(x=>Number.isInteger(x?.day)&&x.counts&&x.times)}catch{errors++}
  function bucket(){
    const today=Math.floor(clock()/day)
    rows=rows.filter(x=>x.day>today-30&&x.day<=today)
    if(rows.at(-1)?.day!==today)rows.push({day:today,counts:{},times:{}})
    return rows.at(-1)
  }
  function count(key,n=1){
    const c=bucket().counts
    c[key]=(c[key]||0)+n
    dirty=true
  }
  function duration(key,ms){
    if(!Number.isFinite(ms)||ms<0)return
    const hist=bucket().times[key]??=Array(bins.length+1).fill(0)
    const i=bins.findIndex(x=>ms<=x)
    hist[i<0?bins.length:i]++
    dirty=true
  }
  function flush(force=false){
    if(!dirty||!force&&clock()-last<60000)return
    last=clock()
    try{writeFileAtomic(file,JSON.stringify(rows),0o600);dirty=false}catch{errors++}
  }
  function summary(days){
    const counts={},times={}
    const first=bucket().day-days+1
    for(const row of rows){
      if(row.day<first)continue
      for(const [k,v] of Object.entries(row.counts))counts[k]=(counts[k]||0)+v
      for(const [k,h] of Object.entries(row.times)){
        const total=times[k]??=Array(bins.length+1).fill(0)
        h.forEach((v,i)=>total[i]+=v)
      }
    }
    for(const [k,h] of Object.entries(times)){
      const n=h.reduce((a,b)=>a+b,0)
      let left=Math.ceil(.95*n)
      times[k]={n,p95Upper:bins[h.findIndex(v=>(left-=v)<=0)]??null}
    }
    return {days,counts,times,errors}
  }
  return {count,duration,flush,report:()=>[summary(7),summary(30)]}
}
