import {withPhoneBudget} from '../../infrastructure/phone-budget.mjs'
import {sessionEvents} from './session-events.mjs'
import fs from 'node:fs'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {localDate,log} from '../../infrastructure/util.mjs'

// In addition to the Tailscale peer check, pin the first Android installation.
export async function serveHistory(req,res,memory,dir){
  const started=performance.now()
  const compact=req.headers['x-her-protocol']==='2'
  const cancelled=new AbortController()
  res.once?.('close',()=>{if(!res.writableEnded)cancelled.abort()})
  const send=(code,body={})=>res.writeHead(code,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'}).end(JSON.stringify(body))
  const key=req.headers['x-companion-history']
  if(req.headers.origin || req.headers['x-companion-client']!=='android' || !/^[a-f0-9]{64}$/.test(key||''))return send(403)
  const day=req.url.match(/^\/history\?day=(\d{4}-\d\d-\d\d)$/)?.[1]
  const detail=req.url.startsWith('/tasks?id=') && req.url.length<=512?new URLSearchParams(req.url.slice(7)).get('id'):null
  const create=req.url==='/tasks/new'&&req.method==='POST'
  const tasks=create||req.url==='/tasks'||!!detail
  if(tasks && req.method!=='GET' && !create&&!(detail&&req.method==='POST'))return send(405)
  const speech=req.url==='/tasks/speech'&&req.method==='POST'
  const life=req.url==='/life'
  if(!speech && !life && !tasks && (!day || !Number.isFinite(Date.parse(day)) || localDate(day)!==day))return send(400)
  try{
    const hash=createHash('sha256').update(key).digest('hex')
    const file=path.join(dir,'history-client.sha256')
    function withTraces(data){
      if(!detail||!data?.task||!memory.taskDialog?.traces)return data
      const traces=memory.taskDialog.traces(detail)
      return traces.length?{...data,traces}:data
    }
    if(req.method==='POST' && !fs.existsSync(file))return send(403)
    if(!fs.existsSync(file))fs.writeFileSync(file,hash,{flag:'wx',mode:0o600})
    if(fs.readFileSync(file,'utf8')!==hash)return send(403)
    if(tasks&&memory.memoryEpoch)res.setHeader?.('X-Her-Scope',createHash('sha256').update(hash+'/'+memory.memoryEpoch()).digest('hex').slice(0,24))
    if(speech){
      if(req.headers['content-type']!=='audio/wav')return send(415)
      const parts=[]
      let n=0
      for await(const chunk of req){
        n+=chunk.length
        if(n>2000000)return send(413)
        parts.push(chunk)
      }
      const start=Date.now()
      try{
        const text=await memory.transcribe(Buffer.concat(parts))
        memory.metric?.('taskSpeechOK',Date.now()-start)
        return send(200,{text})
      }catch(error){
        const reason=error?.code==='NO_SPEECH'?'no_speech':
          error?.code==='ENOENT'?'decoder_missing':error instanceof RangeError?'invalid_audio':
          error?.name==='TimeoutError'?'timeout':Number.isInteger(error?.status)?'provider_'+error.status:'failed'
        memory.metric?.('taskSpeechError',Date.now()-start)
        log('任务语音转写失败 ('+reason+')')
        return send(['invalid_audio','no_speech'].includes(reason)?422:502,{error:reason})
      }
    }
    if(req.method==='POST'){
      function invalid(code){
        if((detail||create)&&compact)res.setHeader('X-Her-Delivery','not-submitted')
        return send(code)
      }
      if(!/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))return invalid(415)
      const chunks=[]
      let size=0
      for await(const chunk of req){
        size+=chunk.length
        if(size>(detail||create?8192:4096))return invalid(413)
        chunks.push(chunk)
      }
      let body
      try{body=JSON.parse(Buffer.concat(chunks).toString())}catch{return invalid(400)}
      if(create){
        if(!compact||!memory.startSession||!memory.nodes?.status)return invalid(503)
        const {key,device,area,engine,text}=body??{}
        if(typeof key!=='string'||!/^[-a-zA-Z0-9]{16,64}$/.test(key)||typeof text!=='string'||!text.trim()||
           text.length>1200||!['claude','codex'].includes(engine)||typeof device!=='string'||typeof area!=='string')return invalid(422)
        const node=memory.nodes.status().find(n=>n.role===device)
        if(!node?.routes?.some(r=>r.device===device&&r.engine===engine&&r.area===area))return invalid(409)
        if(cancelled.signal.aborted)return invalid(408)
        const result=await memory.startSession({key,text:text.trim(),target:{device,area,engine},lookup:req.headers['x-her-lookup']==='1',offline:node.online===false})
        if(!result.id)return invalid(result.code)
        return send(200,result)
      }
      if(detail){
        const result=await withPhoneBudget(cancelled.signal,()=>memory.taskSend(detail,body,{compact,signal:cancelled.signal,
          deadline:compact&&['queue','direct'].includes(body?.action)&&/^(codex|herdr|claude):/.test(detail)?Date.now()+20000:Infinity}))
        if(result.notSubmitted)memory.metric?.('notSubmitted'+result.code)
        if(result.notSubmitted)res.setHeader('X-Her-Delivery','not-submitted')
        memory.metric?.(result.code===200?'taskSubmission':'taskSubmissionError',performance.now()-started)
        return send(result.code,withTraces(result.data))
      }
      if(!life)return send(405)
      if(body?.action==='localSearch'||body?.action==='boardSearch'){
        const q=body.query
        if(typeof q!=='string'||!q.trim()||q.length>200)return send(400)
        return send(200,{search:true,rows:await memory.localRecall(q.trim(),body.action==='boardSearch')})
      }
      const code=memory.editNote(body)
      if(code!==200)return send(code)
    }
    if(detail){
      if(compact&&req.headers['x-her-offline']==='pinned'){
        if(!/^(codex|claude|herdr):[a-f0-9]{12}$/.test(detail))return send(400)
        const epoch=memory.memoryEpoch?.()
        const page=await memory.nodes?.page(detail,undefined,'pinned')
        if(epoch!==memory.memoryEpoch?.()||!page?.events?.length||page.missing||page.stale||page.unavailable)return send(503)
        const {historyId,events,before,total}=page
        return send(200,{task:{id:detail,readOnly:true},stream:{historyId,before,total,
          events:events.map(({uid,ts,role,text})=>({uid,ts,role,text}))}})
      }
      const attempts=req.headers['x-her-pending']
      if(compact&&typeof attempts==='string'&&/^[-a-zA-Z0-9]{16,64}(,[-a-zA-Z0-9]{16,64}){0,59}$/.test(attempts)){
        const turns=memory.taskDialog?.context(detail)?.turns??[]
        const resolved=[]
        for(const k of new Set(attempts.split(','))){
          const turn=turns.find(t=>t.key===k)
          const state=turn?.delivery??memory.taskDialog?.prior?.(detail,k)
          if(['cancelled','queued','sent','consumed','rejected'].includes(state))resolved.push(k+'='+state)
        }
        if(resolved.length)res.setHeader('X-Her-Resolved',resolved.join(','))
      }
      const key=req.headers['x-her-check']
      if(compact&&/^[-a-zA-Z0-9]{16,64}$/.test(key??'')){
        const prior=memory.taskDialog?.context(detail)?.turns.find(t=>t.key===key)
        const delivery=prior?.delivery??memory.taskDialog?.prior?.(detail,key)
        if(delivery&&delivery!=='unknown')return send(200,{submission:{key,delivery,answer:prior?.answer}})
      }
      const read=async(id,before)=>{
        const value=withTraces(await withPhoneBudget(cancelled.signal,()=>memory.taskDetail(id,before)))
        if(!value||!/^[-a-zA-Z0-9]{16,64}$/.test(key??''))return value
        const turn=memory.taskDialog?.context(id)?.turns.find(t=>t.key===key)
        if(!turn){
          const delivery=memory.taskDialog?.prior?.(id,key)
          return delivery?{...value,checked:{key,delivery}}:value
        }
        return {...value,checked:{key,delivery:turn.delivery??'recorded',answer:turn.answer}}
      }
      const data=await read(detail,Number(new URLSearchParams(req.url.slice(7)).get("before")))
      memory.metric?.(data?.task&&!data.stream?.unavailable?'taskDetailReady':'taskDetailUnavailable',performance.now()-started)
      if(data?.task?.readOnly&&data.stream?.unavailable&&!data.stream.stale)return send(503,{unavailable:true})
      if(req.headers.accept==='text/event-stream'&&memory.nodes?.watch&&data?.stream&&!data.stream.unavailable){
        return sessionEvents(res,{...memory,taskDetail:read},detail,data).catch(()=>res.end())
      }
      // Presentation only. Reconciliation, control and SSE never see an
      // offline snapshot as a live feed.
      if(data?.task?.readOnly&&data.stream?.stale&&data.stream.unavailable){
        const {syncedAt,events}=data.stream
        const rows=[...events,{uid:'offline-'+syncedAt,ts:syncedAt,role:'status',text:'连接恢复中，仅显示上次查看的近期记录。'}]
        return send(200,{...data,actions:[],stream:{stale:true,syncedAt,historyId:'offline-'+syncedAt,
          total:rows.length,before:0,controls:[],events:rows}})
      }
      return data?.task?send(200,data):send(data?.unavailable?503:404)
    }
    if(tasks){
      const samples=req.headers['x-her-observed']
      if(typeof samples==='string'&&/^\d{1,8}(,\d{1,8}){0,31}$/.test(samples))
        for(const ms of samples.split(',').map(Number))if(ms<=86400000){
          memory.metric?.('phoneEcho',ms)
          memory.workers?.phoneEcho?.(ms)
        }
      const probe=req.headers['x-her-probe']
      if(probe!==undefined&&(!/^[a-z][a-z0-9_-]{0,47}$/.test(probe)||!await memory.probeDevice?.(probe)))return send(400)
      const board=await withPhoneBudget(cancelled.signal,()=>memory.taskOverview({browse:true}))
      try{
        if((probe||req.headers['x-her-diagnostics']==='1')&&board.insights&&memory.diagnostics){
          board.insights={...board.insights,diagnostics:await memory.diagnostics()}
          if(memory.nodes?.status)board.nodes=memory.nodes.status()
        }
      }catch{memory.metric?.('diagnosticError')}
      memory.metric?.('taskBoardReady',performance.now()-started)
      log('任务中心 '+JSON.stringify({triage:board.insights?.triage,tasks:board.tasks.counts,sessions:board.sessions?.counts,unavailable:board.unavailable}))
      if(req.headers['x-her-board']==='compact'){
        const {list,nodes,insights,unavailable}=board
        return send(200,{list,nodes,insights,unavailable})
      }
      return send(200,board)
    }
    if(!life)return send(200,await memory.history(day))
    const data=memory.lifeView()
    if(req.headers['x-companion-view']==='home')return send(200,{home:data.home})
    if(memory.quality)data.rows.push({group:'通话质量',text:memory.quality()})
    send(200,data)
  }catch{send(500)}
}
