// Runs next to the transcript on the Mac or Ubuntu. All parameters originate
// from the owner-only registry. No raw JSONL, shell screen or reasoning is sent.
function claudeChannelEvent(e,sid){
  if(!e||e.isSidechain||e.sessionId&&e.sessionId!==sid)return
  const body=e.type==='user'&&e.origin?.kind==='channel'?e.message?.content:
    e.type==='attachment'&&e.attachment?.type==='queued_command'?e.attachment.prompt:
    e.type==='queue-operation'&&(e.operation==='enqueue'||e.operation==='remove'&&['absorbed_mid_turn','delivered_to_agent'].includes(e.reason))?e.content:null
  const tag=typeof body==='string'&&body.trim().match(/^<channel\b([^>]*)>([\s\S]*)<\/channel>$/)
  const id=tag&&chanId(body)
  if(id&&/\bsource="her-companion"/.test(tag[1])&&/^[a-f0-9-]{36}$/.test(id)){
    return {id,text:tag[2].trim(),queued:e.type==='queue-operation'&&e.operation==='enqueue'}
  }
}

// Only advance a correlated channel message along its exact parent chain.
// A tool result, unrelated prompt or idle terminal is not a completion.
function claudeRounds(phases){
  let leaf,active=[]
  function accept(e,echo){
    if(!e.uuid||!['user','assistant','attachment','system','progress'].includes(e.type))return
    const interrupted=e.type==='user'&&(e.interruptedByCancel===true||e.rowSource==='harness'&&e.interruptedMessageId)
    const result=e.type==='user'&&Array.isArray(e.message?.content)&&e.message.content.some(b=>b?.type==='tool_result')
    if(!leaf||leaf!==e.parentUuid)active=[]
    leaf=e.uuid
    const phase=interrupted?'interrupted':e.type==='assistant'?
      e.isApiErrorMessage||['max_tokens','refusal','model_context_window_exceeded'].includes(e.message?.stop_reason)?'failed':
      e.message?.stop_reason==='end_turn'?'completed':null:null
    if(phase){
      for(const id of active)if(phases.get(id)==='running')phases.set(id,phase)
      active=[]
    }
    if(echo&&!echo.queued){
      const id='channel:'+echo.id
      if(!phases.has(id)){
        phases.set(id,'running')
        active.push(id)
      }
    }else if(e.type==='user'&&!e.isMeta&&!result)active=[]
  }
  return {accept,get:()=>({leaf,active}),restore:s=>{leaf=s?.leaf;active=s?.active??[]}}
}

export function readSession({kind,pid,sid,file,cursor,stages=false,window}){
  delete process.env.SESSION_MIRROR
  const home=process.env.HOME
  if(pid){
    const record=JSON.parse(fs.readFileSync(path.join(home,'.claude','sessions',pid+'.json'),'utf8'))
    if(record.pid!==pid)throw Error('stale pane')
    sid=record.sessionId
  }
  if(!/^[a-f0-9-]{32,40}$/i.test(sid))throw Error('invalid session')
  const claude=kind==='claude'
  if(claude)file=findClaudeTranscript(sid)
  else if(!file){
    const sql="SELECT rollout_path FROM threads WHERE id='"+sid+"'"
    file=readIndex(path.join(home,'.codex/state_5.sqlite'),sql,false).trim()
  }
  if(!file)return {sid,events:[],missing:true}
  if(!fs.existsSync(file)&&fs.existsSync(file+'.zst'))file+='.zst'
  const root=path.join(home,claude?'.claude/projects':'.codex/sessions')+'/'
  if(!fs.realpathSync(file).startsWith(root)||!file.includes('.jsonl'))throw Error('unbound transcript')
  const archive=!claude&&window?.streamArchive&&!cursor&&file.endsWith('.zst')&&zlib.createZstdDecompress
  if(!claude&&!archive){
    const fd=openPlain(file)
    let header
    try{
      const b=Buffer.alloc(1<<20)
      header=file.endsWith('.zst')?readZst(file,1<<20):b.subarray(0,fs.readSync(fd,b,0,b.length,0))
    }finally{fs.closeSync(fd)}
    const meta=JSON.parse(header.toString('utf8',0,header.indexOf(10)))
    if(meta.type!=='session_meta'||meta.payload.id!==sid)throw Error('wrong thread')
  }
  const t=new Tail(file)
  if(cursor?.sid===sid)t.seek(cursor.off,cursor.fp)
  const reset=!t.off
  let lifecycle,lastReply=reset?undefined:cursor?.lastReply
  const phases=new Map()
  let running
  const fingerprint=text=>crypto.createHash('sha256').update(text.trim()).digest('hex')
  // SessionAdapter ChannelWatch. Only a real consumption record
  // from our server counts. An enqueue or identical text is not an echo.
  const echoes=new Set(),rounds=claudeRounds(phases)
  let replay=false
  const normalize=e=>{
    if(!claude&&e?.type==='event_msg'&&['task_started','task_complete','turn_aborted','task_failed'].includes(e.payload?.type))
      lifecycle={type:e.payload.type,id:e.payload.turn_id}
    if((stages||window)&&!claude&&e?.type==='event_msg'){
      const {type,turn_id:id}=e.payload??{}
      if(type==='task_started'&&id){running=id;phases.set(id,'running')}
      if(id&&['task_complete','turn_aborted','task_failed'].includes(type)){
        phases.set(id,type==='task_complete'?'completed':type==='turn_aborted'?'interrupted':'failed')
        if(running===id)running=undefined
      }
    }
    try{
      const ts=Date.parse(e.timestamp)||Date.now()
      if(claude){
        if(e.isSidechain||e.sessionId&&e.sessionId!==sid)return []
        const echo=claudeChannelEvent(e,sid)
        if(!replay)rounds.accept(e,echo)
        if(e.type==='user'&&(e.interruptedByCancel===true||e.rowSource==='harness'&&e.interruptedMessageId))return [{role:'status',uid:e.uuid,ts,text:'本轮已中断'}]
        if(echo&&!echo.queued){
          const {id,text}=echo
          if(echoes.has(id))return []
          echoes.add(id)
          return [{role:'user',uid:'channel:'+id,ts,text,clientId:id,phaseId:'channel:'+id}]
        }
        if(window&&e.type==='user'&&Array.isArray(e.message?.content)&&e.message.content.some(b=>b?.type==='tool_result'))return []
        const rows=claudeEvents(e)
        if(e.type==='user'&&!e.origin&&/^[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-a[a-f0-9]{3}-[a-f0-9]{12}$/.test(e.uuid))
          for(const row of rows)if(row.role==='user')row.clientId=e.uuid
        return rows
      }
      if(e.type!=='event_msg')return []
      const p=e.payload
      if(p.type==='task_started')lastReply=undefined
      if(p.type==='turn_aborted')return [{role:'status',uid:p.turn_id&&'stop:'+p.turn_id,ts,text:'本轮已中断'}]
      if(p.type==='task_complete'&&typeof p.last_agent_message==='string'&&p.last_agent_message.trim()&&
         fingerprint(p.last_agent_message)!==lastReply){
        return [{role:'assistant',uid:p.turn_id&&'final:'+p.turn_id,ts,text:p.last_agent_message}]
      }
      if(p.type==='item_completed'&&!['UserMessage','AgentMessage'].includes(p.item?.type))return []
      const rows=codexEvents(e,()=>false)
      if((stages||window)&&p.item?.type==='UserMessage'&&/^[a-f0-9-]{36}$/.test(p.item.client_id))
        for(const row of rows)if(row.role==='user')row.clientId=p.item.client_id
      if((stages||window)&&(running||p.turn_id))
        for(const row of rows)if(row.role==='user')row.phaseId=p.turn_id||running
      for(const row of rows)if(row.role==='assistant')lastReply=fingerprint(row.text)
      return rows
    }catch{return []}
  }
  if(archive)return archivedPage(file,sid,window,normalize,phases).then(page=>({...page,lifecycle}))
  if(window&&!cursor&&!file.endsWith('.zst'))return indexedPage(file,sid,window,normalize,{
    claude,get:()=>({running,lastReply,lifecycle,phases:Object.fromEntries(phases),...(claude?{echoes:[...echoes],chain:rounds.get()}:{})}),
    reset:()=>{replay=true;lastReply=running=undefined;echoes.clear()},
    restore:p=>{
      lastReply=p.lastReply;running=p.running;lifecycle=p.lifecycle
      if(claude){rounds.restore(p.chain);for(const id of p.echoes)echoes.add(id)}
      for(const [id,phase] of Object.entries(p.phases))phases.set(id,phase)
    }
  })
  const {evts}=readTail(t,normalize)
  if(t.error)throw Error('transcript unavailable')
  return {sid,reset,lifecycle,cursor:{sid,lastReply,...t.at()},events:evts.filter(e=>e.role==='user'||e.role==='assistant'||e.role==='status').map(({uid,role,ts,text,off,phaseId,clientId})=>({
    uid:uid||String(off),role,ts,text,...(clientId?{clientId}:{}),...(phaseId?{phase:phases.get(phaseId)}:{})
  }))}
}
