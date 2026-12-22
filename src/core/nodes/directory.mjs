import {join} from 'node:path'
import {readJSON,writeFileAtomic} from '../../infrastructure/util.mjs'
import {matches} from '../../tasks/sessions.mjs'
import {projectMatch,policy} from '../../tasks/projects.mjs'

// A bounded, epoch-fenced metadata cache. Offline snapshots can never authorize
// a send, resolve a session on another host, or supply live activity.
export function directory(pool,{dir,epoch=()=>0,work,now=Date.now}={}){
  const file=dir&&join(dir,'session-index.json')
  let cache=file?readJSON(file,{}):{}
  const pending=new Map(),history=new Map()
  const roles=()=>pool.status().filter(x=>x.sessions).map(x=>x.role)
  for(const key of Object.keys(cache))if(key.startsWith('ssh:')){
    const name=key.slice(4)
    if(!cache[name]||cache[name].at<cache[key].at)cache[name]=cache[key]
    delete cache[key]
  }
  const failed=new Map(),reads=new Map()
  function noteRead(role,fence,result){
    if(fence!==epoch())return
    const node=pool.status().find(n=>n.role===role)
    reads.set(role,{fence,at:now(),generation:node?.agent?.reconnects,ok:!!result&&!result.unavailable&&!result.stale&&!result.missing})
  }
  const label=role=>({mac:'Mac','macbook-pro':'MacBook Pro','mac-mini':'Mac mini',ubuntu:'Ubuntu'})[role]??role
  const live=role=>roles().includes(role)
  function entry(role){return cache[role]?.epoch===epoch()?cache[role]:undefined}
  function recent(role,browse=false){
    const row=entry(role)
    // A healthy event-driven index gets a longer browse lifetime while idle.
    // owner() and targeted reads still use the original live TTL.
    const ttl=row?.rows.some(x=>x.id.startsWith('herdr:')||x.status==='working')?15000:45000
    const node=pool.status().find(x=>x.role===role)
    const a=node?.agent
    const useHints=browse&&a?.ready&&now()>=a.last&&now()-a.last<35000
    if(a?.failedAt&&a.failedAt>=(node.checkedAt??0)||a?.power==='sleep'&&(!a.ready||a.powerAt>=(a.checkedAt??0))||
      !useHints&&node?.reachable===false&&now()-node.checkedAt<45000&&node.checkedAt>=row?.at)return
    return row&&(!failed.has(role)||row.unavailable?.length&&failed.get(role).partial)&&now()-row.at<(useHints?90000:ttl)?row:undefined
  }
  function retry(role,fence,partial=false){
    if(fence!==epoch())return
    const n=(failed.get(role)?.n??0)+1
    failed.set(role,{n,partial,until:now()+Math.min(60000,2000*2**Math.min(5,n-1))})
  }
  async function load(role,force=false,background=false,interactive=false){
    if(!live(role))return
    const old=recent(role)
    if(!force&&old)return old
    if(!force&&!interactive&&failed.get(role)?.until>now())return
    if(!pending.has(role)){
      const fence=epoch(),prev=entry(role)
      const delta=!failed.has(role)&&prev&&now()-prev.fullAt<300000
      const prior=new Map(prev?.rows.map(row=>[row.id,row]))
      const known=delta?Object.fromEntries(prev.rows.filter(x=>x.tag&&!x.stale).map(x=>[x.id,x.tag])):undefined
      pending.set(role,Promise.resolve().then(()=>pool.call(role,{operation:'discover',known,...(background?{background:true}:{})})).then(data=>{
        if(fence!==epoch()||!live(role))return
        const {items,unavailable=[],providers,unchanged=[]}=data
        const rows=items.filter(x=>/^(herdr|codex|claude):[a-f0-9]{12}$/.test(x.id)).slice(0,600).map(
          ({id,agent,repository,project,title,workSpace,status,at,origin,tag})=>({id,agent,repository,project,title,workSpace,status,at,origin,tag,
            host:label(role),readOnly:true}))
        for(const id of unchanged)if(known?.[id]&&prior.has(id))rows.push(prior.get(id))
        const ids=new Set(rows.map(x=>x.id))
        // Retain unavailable providers for browsing only. Never let a cached
        // identity resolve an owner or enable a send.
        for(const row of prior.values())if(!ids.has(row.id)&&unavailable.includes(row.id.split(':')[0]))
          rows.push({...row,status:'unknown',stale:true,syncedAt:row.syncedAt??prev.at})
        rows.sort((a,b)=>Number(!!a.stale)-Number(!!b.stale)||b.at-a.at)
        const value={epoch:fence,at:now(),fullAt:delta?prev.fullAt:now(),rows:rows.slice(0,600),unavailable,providers}
        if(unavailable.length)retry(role,fence,true)
        else failed.delete(role)
        cache[role]=value
        if(file)try{writeFileAtomic(file,JSON.stringify(cache),0o600)}catch{console.error('directory cache unavailable')}
        return value
      }).catch(()=>{retry(role,fence)}).finally(()=>pending.delete(role)))
    }
    return pending.get(role)
  }
  function status(){
    return pool.status().map(x=>{
      const v=entry(x.role)
      const fresh=x.checkedAt&&(now()-x.checkedAt<45000||x.probeBy>now()&&now()-x.checkedAt<100000)
      const lost=x.agent?.failedAt&&x.agent.failedAt>=(x.checkedAt??0)
      const online=lost?false:x.agent?.ready&&now()-x.agent.last<35000?true:fresh?x.reachable:undefined
      const sync=pending.has(x.role)?'refreshing':failed.has(x.role)?'retrying':recent(x.role,true)?'ready':v?'stale':'unknown'
      const a=x.agent
      const sleeping=a?.power==='sleep'&&now()-a.powerAt<12*3600000&&(!a.ready||a.powerAt>=(a.checkedAt??0))
      const state=sleeping?'sleep':online===false?'unreachable':online!==true?'unknown':
        a?.ready&&now()-a.last<35000&&a.powerAt>= (x.screenAt??0)&&['locked','unlocked'].includes(a.power)?a.power:
        x.screenLocked&&now()-x.screenAt<45000?'locked':'online'
      const read=reads.get(x.role)
      const current=online===true&&!sleeping
      const checked=current&&read&&read.fence===epoch()&&read.generation===a?.reconnects&&!(a?.failedAt>=read.at)&&now()>=read.at&&now()-read.at<30000
      const capabilities={directory:!current?v?'cached':'offline':sync==='ready'?'live':sync,
        read:checked?read.ok?'verified':'failed':current?'unknown':v?'cached':'offline',readAt:checked?read.at:undefined,
        browse:!!x.sessions&&online===true&&!sleeping,cached:!!v?.rows.length,
        agent:!!a?.ready&&!lost&&!sleeping&&now()-a.last<35000}
      return {...x,sync,capabilities,availability:state,online:sleeping?false:online,reachable:sleeping?false:online,providers:v?.providers??[],lastSync:v?.at,indexed:v?.rows.length}
    })
  }
  function candidates(id){
    if(!id)return roles()
    const known=roles().filter(role=>entry(role)?.rows.some(x=>x.id===id))
    return known.length?known:roles()
  }
  async function discover({query,target,project,paired,passive,browse=false}={}){
    const items=new Map(),unavailable=[]
    const terms=String(query??'').trim().split(/\s+/u)
    await Promise.all(candidates(target).map(async role=>{
      // Only a list projection may return before SSH. Lookups and controls still resolve live.
      const cached=browse&&!target&&!query&&paired
      const fresh=cached?recent(role,true):await load(role,false,!!passive,!!target&&!passive),snapshot=fresh||entry(role)
      if(cached&&!fresh)void load(role,false,true)
      if(!fresh&&(!cached||failed.has(role)))unavailable.push(role)
      else if(fresh)unavailable.push(...fresh.unavailable.map(x=>role+'/'+x))
      if(!snapshot)return
      for(const row of snapshot.rows){
        if(target&&row.id!==target||!projectMatch(project,row.project)||
          !terms.every(term=>matches(term,row.id,row.title,row.repository,row.host,row.agent,...row.project,...row.workSpace)))continue
        const {origin,tag,...x}=row
        if(!paired)x.title=row.repository
        if(!fresh)Object.assign(x,{status:'unknown',stale:true,syncedAt:snapshot.at,
          title:x.title})
        const key=origin||x.id
        const rank=(fresh?2:0)+(role===x.host.toLowerCase()?1:0)
        if(!items.has(key)||items.get(key).rank<rank)items.set(key,{rank,x})
      }
    }))
    return {items:[...items.values()].map(({x})=>x),unavailable}
  }
  async function owner(id,source,background=false){
    if(id.startsWith('work:')){
      const target=source??work?.(id)
      if(target){
        const device=target.device??policy.placement([],target.kind).legacyDevice
        return {role:device,source:{sid:target.sid,kind:target.kind,device}}
      }
      return
    }
    if(!/^(herdr|codex|claude):[a-f0-9]{12}$/.test(id))return
    const sources=await Promise.all(candidates(id).map(async role=>{
      const data=await load(role,false,background,!background)
      if(data?.rows.some(x=>!x.stale&&x.id===id))return {role}
    }))
    const found=sources.filter(Boolean)
    if(found.length===1)return found[0]
  }
  async function page(id,before,source,background){
    if(!/^(work|herdr|codex|claude):/.test(id))return
    const fence=epoch()
    let located
    try{
      located=await owner(id,source,!!background)
      if(!located&&id.startsWith('work:'))return
      if(located){
        const result=await pool.call(located.role,{operation:'observe',id,before,source:located.source,
          ...(background?{background:true}:{}),...(background==='pinned'?{pinned:true}:{})})
        if(fence!==epoch())return
        if(result?.deferred)return {unavailable:true,events:[],controls:[]}
        if(!background&&!before)noteRead(located.role,fence,result)
        if(result?.missing){history.delete(id);return result}
        if(result&&!result.unavailable){
          if(!before&&result.events?.length&&!result.missing){
            history.delete(id)
            if(history.size>=50)history.delete(history.keys().next().value)
            history.set(id,{epoch:fence,at:now(),events:result.events.slice(-35).map(({role,text,uid,ts})=>({role,text:text?.slice(0,4000),uid,ts}))})
          }
          return result
        }
        if(result?.unavailable&&!located.source)retry(located.role,fence)
      }
    }catch{
      if(located&&!background&&!before)noteRead(located.role,fence)
      if(located&&!located.source)retry(located.role,fence)
    }
    const saved=history.get(id)
    if(!before&&saved?.epoch===epoch()&&now()-saved.at<86400000&&candidates(id).some(role=>entry(role)?.rows.some(x=>x.id===id)))
      return {unavailable:true,stale:true,syncedAt:saved.at,events:saved.events,controls:[]}
    return {unavailable:true,events:[],controls:[]}
  }
  async function apply(data,action,text,key,{signal,deadline}={}){
    const {task:{id},stream:s}=data
    const failure=(receipt,delivery='rejected')=>key?{receipt,delivery}:receipt
    if(s?.stale||s?.unavailable||s?.missing||!s?.controls?.includes(action)||!s.binding||id.startsWith('work:'))return failure('会话当前不可操作。')
    const started=Date.now()
    const fence=epoch()
    const target=await owner(id)
    if(signal?.aborted||now()>=deadline||epoch()!==fence)return failure('会话核验已过期，未发送，请刷新后手动重试。')
    if(!target){
      const devices=candidates(id)
      const online=status().some(n=>devices.includes(n.role)&&n.online)
      return failure(online?'设备在线，未能核验原会话，未发送。请刷新会话目录。':'设备离线或暂时无法核验原会话，未发送。')
    }
    try{
      const resolved=Date.now()
      const result=await pool.call(target.role,{operation:'execute',id,key,deadline,locked:s.screenLocked,binding:s.binding,turn:s.turn,busy:s.busy,
        last:s.events.at(-1)?.uid,action,text})
      if(result?.timing)result.timing.resolve=resolved-started
      return result
    }catch(e){
      const rejected=e.message==='stale'||e.message==='offline'
      const value=rejected?failure(e.message==='stale'?'会话已变化，未操作。请刷新。':'设备连接失败，未发送，请手动重试。'):failure('没有核实送达，先查看原会话，不重复投递。','unknown')
      if(key)value.reason=rejected?e.message:e.message==='worker-timeout'?'timeout':'transport'
      return value
    }
  }
  async function watch(id,after,notify,signal,source){
    const fence=epoch(),located=await owner(id,source)
    if(!located||signal.aborted)return
    return pool.call(located.role,{operation:'watch',id,source:located.source,after,signal,
      notify:e=>{if(fence!==epoch())throw Error('expired');notify(e)}})
  }
  async function recover(){
    await Promise.all(roles().filter(role=>failed.get(role)?.until<=now()&&!pending.has(role)).map(role=>load(role,true,true)))
  }
  function registeredOwner(id){
    const matches=roles().filter(role=>entry(role)?.rows.some(row=>row.id===id))
    return matches.length===1?matches[0]:undefined
  }
  return {discover,status,page,apply,watch,recover,registeredOwner,refresh:(role,background=false)=>load(role,true,background),
    retryAt:role=>failed.get(role)?.until}
}
