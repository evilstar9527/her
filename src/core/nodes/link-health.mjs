import {stability} from '../../infrastructure/observability/stability.mjs'
import {readFileSync} from 'node:fs'
import {readJSON,writeFileAtomic,log} from '../../infrastructure/util.mjs'
import {join} from 'node:path'

// UTC daily counts. Only fixed labels and timings; no session IDs or contents.
export function linkHealth(dir,now=Date.now){
  const file=dir&&join(dir,'node-health.json')
  const metrics=dir?stability('links',{clock:now,dir}):null
  const state=file?readJSON(file,{}):{}
  let dirty=false
  const hints=new Map()
  const allowed=new Set(['ok','ssh','offline','timeout','transport','worker-exit','worker-timeout',
    'invalid-response','scan','open','busy','index','codex','herdr','claude','missing','unavailable',
    'rejected','unknown','stale','service','runtime','fallback','direct','alternate','reconnected'])
  function pulse(device,hint){
    const prev=hints.get(device),live=prev?.live
    if(hint?.at)hints.set(device,{at:hint.at,ttl:hint.ttl,live:true})
    else if(prev)prev.live=false
    if(prev&&live!==!!hint?.at)record(device,'pulse',hint?.at?'ok':'offline',0)
  }
  function report(device){
    const days=state[device]??{},at=now(),hint=hints.get(device)
    const layers={}
    for(const kind of ['ssh','directory','observe','delivery','lockedRead','lockedWrite','watch','route','display']){
      const recent=(days.samples??[]).filter(x=>x.kind===kind&&x.at>=at-86400000)
      const last=recent.at(-1)
      if(!last)continue
      const times=recent.filter(x=>x.outcome==='ok').map(x=>x.ms).sort((a,b)=>a-b)
      layers[kind]={at:last.at,result:last.outcome,ms:last.ms,n:recent.length,ok:times.length,
        p95:times[Math.ceil(.95*times.length)-1],downAt:days[kind+'DownAt']}
    }
    // Current UTC hour plus 23 complete hours, independent of the sample ring.
    const hour=Math.floor(at/3600000)
    const totals={}
    for(const [key,row] of Object.entries(days.hours??{})){
      if(+key<=hour-24||+key>hour)continue
      for(const [kind,[n,ok]] of Object.entries(row)){
        const total=totals[kind]??={n:0,ok:0}
        total.n+=n;total.ok+=ok
      }
    }
    return {totals,pulse:hint&&{...hint,live:hint.live&&at-hint.at<hint.ttl*1000},layers,
      events:(days.incidents??[]).filter(x=>x.at>=at-86400000).slice(-10).reverse()}
  }
  function record(device,kind,outcome,ms){
    if(!['ssh','directory','observe','delivery','lockedRead','lockedWrite','watch','route','pulse','display','fallback'].includes(kind))return
    if(!allowed.has(outcome))outcome='unknown'
    ms=Number.isFinite(ms)?Math.max(0,Math.round(ms)):0
    const t=now(),day=new Date(t).toISOString().slice(0,10)
    const days=state[device]??={}
    const samples=days.samples??=[]
    const incidents=days.incidents??=[]
    const last=samples.findLast(x=>x.kind===kind)
    samples.push({at:t,kind,outcome,ms})
    if(samples.length>512)samples.shift()
    if(kind==='route'||kind==='fallback'){
      if(kind==='fallback'||last?.outcome!==outcome)incidents.push({at:t,kind,outcome,ms})
      if(incidents.length>48)incidents.shift()
      dirty=true
      return
    }
    const hour=Math.floor(t/3600000)
    const hours=days.hours??={}
    if(!hours[hour]){
      for(const h of Object.keys(hours))if(+h<=hour-168)delete hours[h]
      hours[hour]={}
    }
    const bucket=hours[hour][kind]??=[0,0]
    bucket[0]++
    if(outcome==='ok')bucket[1]++
    const row=days[day]??={}
    const counts=row[kind]??={samples:0,totalMs:0}
    counts.samples++
    counts.totalMs+=ms
    counts[outcome]=(counts[outcome]??0)+1
    const down=kind+'DownAt'
    if(outcome!=='ok'&&last?.outcome!==outcome)incidents.push({at:t,kind,outcome,ms})
    if(outcome==='ok'&&days[down]!=null){
      incidents.push({at:t,kind,outcome:'reconnected',ms:t-days[down]})
      counts.recoveries=(counts.recoveries??0)+1
      counts.lastRecoveryMs=t-days[down]
      counts.recoveryMs=(counts.recoveryMs??0)+counts.lastRecoveryMs
      log('node recovered',device,kind,counts.lastRecoveryMs)
      delete days[down]
    }else if(outcome!=='ok'&&kind!=='delivery'&&kind!=='lockedWrite'){
      days[down]??=t
      counts.lastIssue=outcome
      counts.lastFailureAt=t
    }
    if(incidents.length>48)incidents.shift()
    for(const key of Object.keys(days))if(/^\d{4}-/.test(key)&&Date.parse(key)<t-30*86400000)delete days[key]
    dirty=true
  }
  function flush(){
    metrics?.flush(true)
    if(!file||!dirty)return
    try{writeFileAtomic(file,JSON.stringify(state),0o600);dirty=false}catch{log('node health save failed')}
  }
  return {record,flush,report,pulse,metrics}
}

// A pulse is only a hint to refresh. It never establishes identity or
// authorizes an operation. SSH still verifies the original Mac host key.
export function monitorLinks(gateway,nodes,readPulse,now=Date.now,stats){
  const events=new Map(),next=new Map(),misses=new Map(),links=new Map()
  function tick(){
    const t=now()
    for(const device of gateway.sessions){
      const onLink=gateway.pulses.includes(device)
      const hint=onLink?readPulse(device):null
      if(onLink)stats?.pulse(device,hint)
      const beat=hint?.version??hint
      const old=events.get(device)
      const agent=gateway.agentStatus?.(device)
      const online=agent?.ready&&t-agent.last<35000&&agent.power!=='sleep'
      const generation=online?String(agent.reconnects??0):null
      const returned=online&&links.has(device)&&generation!==links.get(device)
      if(returned&&agent.recoveredAt&&t-agent.recoveredAt<5000)stats?.metrics?.duration('agent',agent.recoveredMs)
      links.set(device,generation)
      if(old!==beat||returned){
        events.set(device,beat)
        next.set(device,0)
      }
      if(t<(next.get(device)??0))continue
      const refresh=returned||!!beat&&beat!==old
      if(refresh)gateway.wake?.(device)
      const healthy=gateway.health.get(device)?.reachable===true
      const idle=healthy&&hint?.ttl>7
      const failures=healthy||refresh?0:(misses.get(device)??0)+1
      misses.set(device,failures)
      const offlineDelay=Math.min(90000,10000*2**Math.max(0,failures-2))
      next.set(device,t+(idle?Math.min(hint.ttl*1000,90000):healthy?30000:offlineDelay))
      // Fresh pulse extends the lifetime of a *previously* verified idle SSH
      // path. It never turns a failed probe into a successful connection.
      const state=gateway.health.get(device)
      if(state)state.probeBy=next.get(device)+5000
      const scan=refresh||onLink&&state?.reachable===false||state?.directoryIssue
      if(scan)void Promise.resolve(nodes.refresh(device,true)).catch(()=>{})
      if(agent?.ready&&t-agent.last<35000)continue
      if(!scan)void gateway.prepare(device,undefined,true,true).catch(()=>{})
    }
  }
  return tick
}

export function startLinks(gateway,nodes,stats){
  function readPulse(device){
    try{
      const data=JSON.parse(readFileSync('/run/her-link/'+device,'utf8'))
      const ttl=[7,40,105].includes(data.ttl)?data.ttl:7
      return Date.now()-data.at<ttl*1000?{version:data.version,ttl,at:data.at}:null
    }catch{return null}
  }
  const tick=monitorLinks(gateway,nodes,readPulse,Date.now,stats)
  const pulse=setInterval(tick,1000).unref(),save=setInterval(stats.flush,30000).unref()
  return ()=>{clearInterval(pulse);clearInterval(save);stats.flush()}
}

// A registered device only. The probe checks command presence and refreshes
// metadata, without starting Codex or opening any desktop conversation.
export function diagnostics(gateway,nodes,stats,now=Date.now){
  const jobs=new Map()
  function probe(role){
    if(!gateway.sessions.includes(role))return false
    const prior=jobs.get(role)
    if(prior&&(prior.running||now()-prior.started<10000))return true
    const job={started:now(),running:true}
    jobs.set(role,job)
    const engines=new Set(gateway.routes.filter(r=>r.device===role).map(r=>r.engine))
    const check=async()=>{
      try{
        await gateway.prepare(role)
        const [scan,...tools]=await Promise.allSettled([nodes.refresh(role),...[...engines].map(e=>gateway.prepare(role,e))])
        job.ok=!!scan.value&&!gateway.health.get(role)?.directoryIssue&&!scan.value.unavailable?.length&&!tools.some(x=>x.status==='rejected')
      }catch{job.ok=false}
      finally{job.running=false;job.ended=now()}
    }
    void check()
    return true
  }
  function snapshot(){
    return Object.fromEntries([...new Set([...gateway.sessions,'android'])].map(role=>[role,{
      ...stats.report(role),probe:jobs.has(role)?{...jobs.get(role)}:undefined,
      retryAt:nodes.retryAt?.(role),expectsPulse:gateway.pulses.includes(role)
    }]))
  }
  return {probe,snapshot}
}
