import {join} from 'node:path'
import {readJSON,localStamp} from '../util.mjs'
import {storageHealth,modelTraffic,contextTraffic,trends,responseWindow} from '../storage/state.mjs'

// A slow or missing diagnostics source must never fail a task list.
export function systemSummary(dir,memory){
  let cached,until=0
  return ()=>{
    if(Date.now()<until)return cached
    const lines=['Gateway 在线']
    for(const [name,r] of Object.entries(memory.workers?.stats?.()??{}))
      lines.push(name+' · 在途 '+r.active+' · 等待 '+r.waiting+' · 本次启动后失败 '+r.failed)
    const root=join(dir,'..')
    try{
      const state=readJSON(join(dir,'life-health.json'),{})
      const services=memory.workers?.services?.()
      if(services){
        state.reflect=services.memory?.check??readJSON(join(dir,'memory-health.json'),{})
        const check=state.reflect,exec=services.execution
        const stats=storageHealth(),hits=memory.recallStats?.()
        lines.push('数据库 · 写锁最长等待 '+stats.maxWait+' ms · 慢写 '+stats.slow+' · 忙 '+stats.busy+' · 丢弃指标 '+stats.dropped)
        const loop=memory.workers?.eventLoop?.()
        if(loop)lines.push('对话事件循环采样间隔 · P95 '+loop.p95+' ms · P99 '+loop.p99+' ms · 最长 '+loop.max+' ms')
        if(stats.samples)lines.push('最近 '+stats.samples+' 次写事务 · P95 '+stats.p95+' ms · P99 '+stats.p99+' ms')
        if(exec){
          lines.push('任务执行 · 运行 '+(services.devices?.jobs??exec.jobs??'未知')+' · 手机页面 '+exec.pages+' · 待确认回执 '+exec.pending+' · 确认异常 '+(exec.receiptFailures??0))
          lines.push('任务恢复巡检 '+(exec.lastRecovery?localStamp(exec.lastRecovery)+(Date.now()-exec.lastRecovery>30000?' · 已超时':''):'等待首次巡检'))
        }
        if(hits?.queries)lines.push('记忆关键词匹配 '+hits.matched+' / '+hits.queries+' · 本次启动')
        lines.push('记忆提交冲突 '+(check.conflicts??0)+' 次'+(check.advancedAt?' · 最近推进 '+localStamp(check.advancedAt):''))
        if(check.stalled>=3)lines.push('记忆整理积压 · 连续 '+check.stalled+' 轮未推进')
        if(check.next&&Date.now()>check.next+180000)lines.push('记忆检查已超时')
        for(const [key,title] of [['execution','任务执行'],['devices','设备连接'],['memory','长期记忆']])
          lines.push(title+'服务 '+(services[key]?'在线':services[key]===null?'暂不可用':'待检测'))
      }
      const responses=responseWindow(root)
      if(responses?.total)lines.push('主对话近 24 小时生成成功 '+responses.ok+' / '+responses.total+
        (responses.ok?' · P95 '+responses.p95+' ms':''))
      else lines.push('主对话近 24 小时暂无生成样本')
      const handoff=handoffHealth(root)
      if(handoff)lines.push('话题交接待恢复 '+handoff.pending+' 项 · 长期失败或日记缺失 '+handoff.failed+' 项')
      const pending=services?.memory?.check?.count!=null?state.reflect:memory.backlog?.()
      if(pending){
        lines.push('待整理对话 '+pending.count+(pending.oldest?' · 最早 '+localStamp(pending.oldest):''))
        if(pending.last)lines.push('上次整理 '+localStamp(pending.last))
      }
      for(const [op,title] of [['reflect','记忆检查'],['think','思考'],['explore','阅读']]){
        const r=state[op]
        if(r?.failures)lines.push(title+'失败 '+r.failures+' 次 · '+r.reason+' · 下次 '+localStamp(r.next))
        else if(r?.lastOK)lines.push(title+'正常 · '+localStamp(r.lastOK))
      }
      const backup=readJSON(join(root,'vault/status.json'),{})
      lines.push(backup.at?'加密快照 '+localStamp(backup.at)+(Date.now()-backup.at>7200000?' · 已超时':''):'尚无快照记录')
      const today=new Date().toISOString().slice(0,10)
      for(const r of modelTraffic(root).filter(x=>x.day===today))
        lines.push(r.model+' · 今日请求 '+r.calls+' · 失败 '+r.errors+' · 平均响应头 '+Math.round(r.totalMs/Math.max(1,r.calls))+' ms（UTC）')
      for(const x of contextTraffic(root)){
        const rate=x.cacheSamples&&x.cacheInput?Math.round(100*x.totalCached/x.cacheInput)+'%':'未知'
        lines.push(x.model+' · 24h 平均输入 '+x.avgInput+' · 缓存 '+rate+' · '+x.samples+' 次')
        lines.push('用量明细 '+x.model+' · 峰值 '+x.peakInput+' · 平均未缓存 '+(x.avgUncached??'未知')+' · 缓存样本 '+x.cacheSamples+'/'+x.samples)
      }
    }catch{lines.push('部分指标暂不可用')}
    until=Date.now()+15000
    return cached=lines.join('\n')
  }
}

// No prompt, task, device identifier or command crosses this projection.
export function serviceTrend(dir){
  let cached,until=0
  return ()=>{
    const now=Date.now()
    if(now<until)return cached
    try{
      const rows=readJSON(join(dir,'quality.json'),[])
      const voice=rows.filter(r=>r.at>=now-86400000&&r.kind==='audible'&&Number.isFinite(r.ms)).map(r=>r.ms).sort((a,b)=>a-b)
      const nodes=readJSON(join(dir,'node-health.json'),{})
      const links=[]
      for(const [name,days] of Object.entries(nodes)){
        for(const kind of name==='android'?['display']:['ssh','directory','observe','delivery','watch']){
        let samples=0,ok=0,recoveries=0,ms=0
        for(const [day,row] of Object.entries(days)){
          if(!/^\d{4}-/.test(day)||Date.parse(day)<now-7*86400000||!row[kind])continue
          const r=row[kind]
          samples+=r.samples;ok+=r.ok??0;recoveries+=r.recoveries??0;ms+=r.recoveryMs??0
        }
        if(samples)links.push({name,kind,samples,ok,recoveries,avgMs:recoveries?Math.round(ms/recoveries):null})
        }
      }
      cached={...trends(join(dir,'..')),links,voice:{n:voice.length,p50:voice[Math.ceil(voice.length*.5)-1],p95:voice[Math.ceil(voice.length*.95)-1]}}
      until=now+15000
      return cached
    }catch{return undefined}
  }
}

export function handoffHealth(root){
  const chat=readJSON(join(root,'chat/state.json'),null)
  if(!chat?.threads)return
  let pending=0,failed=0
  for(const t of Object.values(chat.threads)){
    failed+=t.missingHandoffs??0
    pending+=t.deferredHandoffs?.length??0
    if(t.handoffFailed&&!t.handoffDone)failed++
    else if(t.status==='open'?t.partialFail?.count:t.pendingHandoff&&t.handoffFail?.count)pending++
  }
  return {pending,failed}
}
