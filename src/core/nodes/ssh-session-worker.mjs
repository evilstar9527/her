// Sent over stdin together with the existing session-adapter reader. Nothing is
// installed on the target. No remote paths or native session IDs leave it.
import {tmpdir as tempRoot} from 'node:os'

// Publish a non-empty directory atomically. Only a verified dead owner's
// unique child may be removed. A competing owner makes rmdir fail closed.
function controlLease(lock){
  const token=process.pid+'-'+crypto.randomUUID()
  const marker=path.join(lock,token)
  try{
    const stat=fs.lstatSync(lock)
    if(!stat.isDirectory()||stat.uid!==process.getuid())return
    const owners=fs.readdirSync(lock)
    if(owners.length!==1||!/^\d+-[a-f0-9-]{36}$/.test(owners[0]))return
    const pid=Number(owners[0].split('-')[0])
    try{process.kill(pid,0);return}catch(e){if(e.code!=='ESRCH')return}
    fs.rmdirSync(path.join(lock,owners[0]))
    fs.rmdirSync(lock)
  }catch(e){if(e.code!=='ENOENT')return}
  const staging=lock+'.'+token
  try{
    fs.mkdirSync(staging,{mode:0o700})
    fs.mkdirSync(path.join(staging,token),{mode:0o700})
    fs.renameSync(staging,lock)
  }catch{
    try{fs.rmdirSync(path.join(staging,token));fs.rmdirSync(staging)}catch{}
    return
  }
  return ()=>{try{fs.rmdirSync(marker);fs.rmdirSync(lock)}catch{}}
}

// The MCP process is local to the selected Claude PID. Never fall back to
// keystrokes or resume after attempting a channel write.
function claudeSocket(home,client){
  if(!client?.startedAt||!['idle','busy','working'].includes(client.status))return
  const dir=path.join(home,'.her-claude'),file=path.join(dir,client.pid+'.sock')
  try{
    const d=fs.lstatSync(dir),s=fs.lstatSync(file)
    if(d.isDirectory()&&!(d.mode&0o077)&&d.uid===process.getuid()&&s.isSocket()&&s.uid===d.uid)
      return {file,generation:[client.pid,client.startedAt,s.ino,s.ctimeMs]}
  }catch{}
}
function validClaudeInput({key,deadline,text}){
  return /^[-a-zA-Z0-9]{16,64}$/.test(key??'')&&Number.isSafeInteger(deadline)&&deadline>Date.now()&&
    typeof text==='string'&&text.trim()&&text.length<=1200&&!/^\s*[/!]|[\x00-\x08\x0b-\x1f\x7f]|<\/?channel\b/i.test(text)
}
async function sendClaude(native,client,request,busy){
  const no={delivery:'rejected',receipt:'Claude 通道不可用或请求无效，未发送。'}
  const unknown={delivery:'unknown',receipt:'未确认 Claude 收到消息，请核对原会话，不自动重发。'}
  if(!/^[-a-zA-Z0-9]{16,64}$/.test(request.key??'')||!Number.isSafeInteger(request.deadline)||request.deadline<=Date.now())return no
  const {connect}=await import('node:net')
  const id=queueMessageId(request.key)
  const sid=client.sessionId
  let file=findClaudeTranscript(sid),mark=0
  if(file)try{
    const fd=openPlain(file)
    try{mark=fs.fstatSync(fd).size}finally{fs.closeSync(fd)}
  }catch{}
  const result=await new Promise(resolve=>{
    let sent=false,result=''
    const socket=connect(native.file,()=>{
      sent=true
      socket.end(JSON.stringify({id,sid:client.sessionId,start:client.startedAt,
        deadline:request.deadline,text:request.text,busy}))
    })
    socket.setTimeout(1800,()=>socket.destroy())
    socket.on('data',s=>{result+=s})
    socket.on('error',()=>socket.destroy())
    socket.on('close',()=>resolve(sent?result:'no'))
  })
  if(result==='no')return {...no,reason:'no_consumer'}
  // A connected MCP server can still have Channels disabled by Claude.
  // A large API record may push the echo out of the tail before the first poll.
  // Check both the pre-send boundary and the latest bytes, with a fixed budget.
  const until=Math.min(request.deadline-100,Date.now()+(file?2000:4200))
  while(Date.now()<until){
    await new Promise(resolve=>setTimeout(resolve,150))
    file??=findClaudeTranscript(sid)
    if(!file)continue
    try{
      const fd=openPlain(file)
      let lines
      try{
        const size=fs.fstatSync(fd).size,tail=Math.max(0,size-131072)
        const start=size<mark?0:mark
        lines=[]
        for(const offset of start<tail?[start,tail]:[tail]){
          const buf=Buffer.alloc(Math.min(size-offset,131072))
          const n=fs.readSync(fd,buf,0,buf.length,offset)
          lines.push(...buf.toString('utf8',0,n).split('\n').filter(line=>line.includes(id)))
        }
      }finally{fs.closeSync(fd)}
      for(const line of lines.reverse()){
        let event
        try{event=JSON.parse(line)}catch{continue}
        const echo=claudeChannelEvent(event,sid)
        if(echo?.id===id&&echo.text===request.text.trim())return {delivery:echo.queued?'queued':'sent',receipt:echo.queued?
          'Claude 原生队列已接收，等待会话回显。':'Claude 原会话已收到消息。'}
      }
    }catch{break}
  }
  return unknown
}

async function serveSession({root,roots,desktop,queueBin,controlSocket,nativeIndex=false,legacySessionIds=false,device,request,settings,namespace=device+'/',includeHome=false}){
  const home=process.env.HOME
  if(request.operation==='watch'&&request.source&&request.id.startsWith('work:')&&request.source.device===device)
    return watchTranscript({...request.source,after:request.after})
  const scopes=Object.entries(roots??{'':root}).flatMap(([area,dir])=>{
    try{return [[area,fs.realpathSync(dir)]]}catch{return []}
  }).sort((a,b)=>b[1].length-a[1].length)
  const areaFor=cwd=>scopes.find(([,root])=>cwd===root||cwd.startsWith(root+path.sep))?.[0]
  const inScope=cwd=>areaFor(cwd)!=null||(includeHome&&cwd===fs.realpathSync(home))
  const workspace=cwd=>areaFor(cwd)??(scopes.length===1?scopes[0][0]:undefined)
  const digest=x=>crypto.createHash('sha256').update(JSON.stringify(x)).digest('hex')
  const output=value=>{
    if(request.measure){
      const u=process.resourceUsage()
      value.resources={cpu:Math.round((u.userCPUTime+u.systemCPUTime)/1000),peak:u.maxRSS}
    }
    return process.stdout.write(JSON.stringify(value)+'\n')
  }
  const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
  const directories=(dir)=>{try{return fs.readdirSync(dir,{withFileTypes:true})}catch{return []}}
  const parse=line=>{try{return JSON.parse(line)}catch{return null}}
  function sample(file,end=false){
    if(file.endsWith('.zst'))return end?'':readZst(file,131072).toString()
    const fd=openPlain(file)
    try{
      const size=fs.fstatSync(fd).size,n=Math.min(size,131072)
      const block=Buffer.alloc(n)
      fs.readSync(fd,block,0,n,end?size-n:0)
      return block.toString()
    }finally{fs.closeSync(fd)}
  }
  const available=kind=>process.env.PATH.split(':').some(dir=>{
    try{fs.accessSync(path.join(dir,kind),fs.constants.X_OK);return true}catch{return false}
  })
  const providers=['claude','codex'].filter(available)
  const attached=new Set(),clients=new Map()
  const registryDir=path.join(home,'.claude/sessions')
  for(const entry of directories(registryDir)){
    if(!entry.isFile()||!/^\d+\.json$/.test(entry.name))continue
    try{
      const data=parse(fs.readFileSync(path.join(registryDir,entry.name),'utf8'))
      if(data?.pid>0&&entry.name===data.pid+'.json'){
        process.kill(data.pid,0)
        attached.add(data.sessionId)
        clients.set(data.sessionId,clients.has(data.sessionId)?null:data)
      }
    }catch{continue}
  }
  // Preserve the registered node's public IDs. A live pane is bound to
  // its local PID, creation time, transcript and current turn on every use.
  const herdr=path.join(home,'.local/bin/herdr-core')
  const command=(bin,args)=>execFileSync(bin,args,{encoding:'utf8',timeout:5000,maxBuffer:8<<20,stdio:['ignore','pipe','ignore']})
  if(request.pinned&&desktop&&process.platform==='darwin'){
    try{
      if(!command('/usr/bin/pmset',['-g','batt']).includes('AC Power'))return output({deferred:true,events:[],controls:[]})
    }catch{return output({deferred:true,events:[],controls:[]})}
  }
  const readPane=args=>JSON.parse(command(herdr,[...args,'--json']))
  const paneId=address=>'herdr:'+crypto.createHash('sha256').update(namespace+address).digest('hex').slice(0,12)
  const busyStates=['working','running','busy']
  function inspect(row){
    const x=readPane(['get',row.address])
    if(x.address!==row.address||x.state!=='live'||x.status?.app!==row.agent||!Number.isInteger(x.foreground?.pid))return
    const cwd=fs.realpathSync(x.cwd)
    if(!nativeIndex&&!inScope(cwd))return
    const pid=x.foreground.pid
    const reg=parse(fs.readFileSync(path.join(registryDir,pid+'.json'),'utf8'))
    if(reg?.pid!==pid||!uuid.test(reg.sessionId))return
    const sid=reg.sessionId
    const target={address:x.address,born:x.created_ms,pid,state:x.status.state,turn:x.turn}
    const native=clients.get(sid)?.pid===pid&&claudeSocket(home,reg)
    const binding=digest([target.address,target.born,pid,sid,native?.generation])
    return {target,sid,cwd,binding,native,reg,name:x.name?.slice(0,100),origin:'claude:'+digest([device,'claude',sid]).slice(0,12)}
  }
  function livePage(row){
    const info=inspect(row)
    if(!info)return
    const {target,sid,binding}=info
    const {events,missing,receipts,total=0,before=0}=readSession({kind:'claude',sid,window:{before:request.before,receipts:request.background}})
    const busy=busyStates.includes(target.state)
    const controls=missing?(info.native&&target.state==='idle'&&target.turn===0&&info.reg.status==='idle'?['add']:[]):busy?['add','redirect','pause']:['idle','done'].includes(target.state)?['add','resume']:[]
    return {target,binding,native:info.native,reg:info.reg,page:{binding,channel:info.native?'claude-channel':'terminal',claudeConsumer:info.native?'registered':'missing',controls,total,busy,turn:target.turn,before,events,receipts}}
  }
  const live=[],unavailable=[]
  if(!request.id||request.id.startsWith('herdr:')){
    let panes=[]
    if(fs.existsSync(herdr)){
      try{panes=readPane(['ls']).terminals.filter(x=>/^t[a-z0-9]+$/.test(x.address)&&['claude','claude-code'].includes(x.agent))}
      catch{unavailable.push('herdr')}
    }
    for(const row of panes){
      const id=paneId(row.address)
      if(request.id){
        if(id!==request.id)continue
        const current=livePage(row)
        if(!current)break
        const {target,page,binding}=current
        if(request.operation==='watch'){
          const info=inspect(row)
          if(info?.binding!==binding)throw Error('changed')
          return watchTranscript({kind:'claude',sid:info.sid,file:findClaudeTranscript(info.sid),after:request.after})
        }
        if(request.operation==='observe')return output(bounded(page))
        if(request.before!=null||request.operation!=='execute'||!page.controls.includes(request.action)||binding!==request.binding||
           request.turn!==page.turn||request.busy!==page.busy||request.last!==page.events.at(-1)?.uid)return output({error:'stale'})
        if(request.deadline&&Date.now()>=request.deadline)return output({error:'stale'})
        const send=current.native?()=>sendClaude(current.native,current.reg,request,request.action==='redirect'?false:page.busy):undefined
        if(send&&request.action!=='pause'&&!validClaudeInput(request))return output({error:'stale'})
        const receipt=await controlClaude({structured:true,send,target,binding,turn:page.turn,action:request.action,text:request.text,
          refresh:()=>inspect(row),command,herdr})
        if(send&&request.action!=='pause'&&typeof receipt==='string')return output({delivery:'rejected',receipt})
        return output(typeof receipt==='string'?{receipt}:receipt)
      }
      try{
        const info=inspect(row)
        if(info)live.push({id,area:workspace(info.cwd),agent:'Claude',origin:info.origin,name:info.name,repository:path.basename(info.cwd),
          status:info.target.state,at:info.target.born})
      }catch{unavailable.push('herdr')}
    }
    if(request.id)return output({unavailable:true,controls:[],events:[]})
  }
  const records=[]
  let index
  const titles=new Map(),nativeFiles=new Map()
  const discover=request.operation==='discover'
  const known=discover?request.known:null
  let indexIssue
  if(nativeIndex&&(!request.id||request.id.startsWith('codex:')))try{
    const sql="SELECT id,cwd,rollout_path,source,substr(title,1,180) AS title"+(desktop?',name,originator':'')+" FROM threads WHERE archived=0 AND source IN ('cli','exec','vscode','appServer','desktop')"
    index=new Map(JSON.parse(readIndex(path.join(home,'.codex/state_5.sqlite'),sql)||'[]').map(x=>[x.id,x]))
    for(const [sid,x] of index)nativeFiles.set(x.rollout_path.replace(/\.zst$/,''),sid)
    try{
      // SQLite supplies the authoritative fallback title. Bound auxiliary overrides.
      const fd=openPlain(path.join(home,'.codex/session_index.jsonl'))
      let lines
      try{
        const size=fs.fstatSync(fd).size,n=Math.min(size,2<<20)
        const buf=Buffer.alloc(n)
        const count=fs.readSync(fd,buf,0,n,size-n)
        lines=buf.toString('utf8',0,count).split('\n')
        if(size>n)lines.shift()
      }finally{fs.closeSync(fd)}
      for(const line of lines){
        const row=parse(line)
        if(typeof row?.thread_name==='string'&&index.has(row.id))titles.set(row.id,row.thread_name.slice(0,180))
      }
    }catch{}
  }catch(e){
    // No raw transcript fallback: it would expose archived or non-user threads.
    indexIssue=e.status===14?'open':e.status===5?'busy':e.killed?'timeout':'index'
    unavailable.push('codex')
    index=null
  }
  function scan(dir,depth,kind){
    let entries
    try{entries=fs.readdirSync(dir,{withFileTypes:true})}
    catch(e){
      // A denied mount or an unavailable session root is not an empty library.
      if(e.code!=='ENOENT'||kind==='codex'&&depth===3&&index?.size)throw e
      return
    }
    for(const entry of entries){
      const file=path.join(dir,entry.name)
      if(entry.isDirectory()&&depth>0)scan(file,depth-1,kind)
      if(depth!==0||!entry.isFile()||!entry.name.endsWith('.jsonl')&&!entry.name.endsWith('.jsonl.zst'))continue
      const sid=kind==='codex'&&index?nativeFiles.get(file.replace(/\.zst$/,'')):entry.name.replace(/\.jsonl(\.zst)?$/,'').slice(-36)
      if(!uuid.test(sid))continue
      if(kind==='codex'&&index&&!index.has(sid))continue
      const hash=kind==='codex'&&nativeIndex&&!legacySessionIds?crypto.createHash('sha256').update(namespace+sid).digest('hex'):digest([device,kind,sid])
      const id=kind+':'+hash.slice(0,12)
      if(request.id&&request.id!==id)continue
      try{
        const indexed=kind==='codex'&&index?.get(sid)
        if(indexed&&file!==indexed.rollout_path&&file!==indexed.rollout_path+'.zst')continue
        const stat=fs.statSync(file)
        const tag=discover?digest([id,stat.dev,stat.ino,stat.size,stat.mtimeMs,stat.ctimeMs,attached.has(sid),
          indexed?.cwd,indexed?.title,titles.get(sid),roots,root,includeHome]).slice(0,24):undefined
        if(tag&&known?.[id]===tag&&!live.some(x=>x.origin===id)){
          records.push({id,unchanged:true,at:stat.mtimeMs})
          continue
        }
        const head=indexed?[]:sample(file).split('\n').map(parse)
        const meta=indexed||(kind==='claude'?head.find(x=>x?.sessionId===sid&&x.cwd):head.find(x=>x?.type==='session_meta'&&x.payload?.id===sid)?.payload)
        if(!meta?.cwd||!path.isAbsolute(meta.cwd))continue
        const exists=fs.existsSync(meta.cwd)
        const cwd=exists?fs.realpathSync(meta.cwd):meta.cwd
        if(!indexed&&(!exists||!inScope(cwd)))continue
        const tailText=request.id&&file.endsWith('.zst')?readZst(file)?.subarray(-131072).toString():sample(file,true)
        const tail=(tailText??'').split('\n').map(parse).reverse()
        const state=kind==='claude'?tail.find(e=>e?.sessionId===sid&&['user','assistant'].includes(e.type)):
          tail.find(e=>e?.type==='event_msg'&&['task_started','task_complete','turn_aborted','task_failed'].includes(e.payload?.type))
        // A closed Claude run can end after tool use, with the final usage
        // record far beyond the last conversational event in the tail.
        const closed=kind==='claude'&&tail.find(e=>e?.sessionId===sid)?.type==='cost-state'
        const done=kind==='claude'?
          closed||state?.interruptedByCancel===true||state?.type==='assistant'&&['end_turn','stop_sequence'].includes(state.message?.stop_reason):
          ['turn_aborted','task_complete'].includes(state?.payload?.type)
        const status=attached.has(sid)?'unknown':done?'done':state?'working':'unknown'
        const binding=digest([device,kind,sid,cwd,stat.dev,stat.ino,stat.size,stat.mtimeMs])
        if(kind==='claude'&&request.operation==='discover'){
          // Use native titles only, never promote a private prompt or tool output to metadata.
          const named=(row)=>row?.sessionId===sid&&!row.isSidechain
          const latest=(type,key)=>tail.find(x=>named(x)&&x.type===type)?.[key]??
            head.findLast(x=>named(x)&&x.type===type)?.[key]
          const name=latest('custom-title','customTitle')||latest('ai-title','aiTitle')
          if(typeof name==='string')titles.set(sid,name)
        }
        records.push({id,tag,kind,cwd,file,sid,binding,status,exists,at:stat.mtimeMs})
      }catch(e){
        if(['EACCES','EPERM','ETIMEDOUT','EIO','EMFILE'].includes(e.code)&&!unavailable.includes(kind))unavailable.push(kind)
      }
    }
  }
  for(const [kind,dir,depth] of [['claude','.claude/projects',1],['codex','.codex/sessions',3]]){
    if(request.id&&!request.id.startsWith(kind+':')||kind==='codex'&&nativeIndex&&!index)continue
    try{scan(path.join(home,dir),depth,kind)}catch{unavailable.push(kind)}
  }
  if(request.operation==='discover'){
    const recent=records.sort((a,b)=>b.at-a.at).slice(0,500)
    const unchanged=recent.filter(x=>x.unchanged).map(x=>x.id)
    const items=recent.filter(x=>!x.unchanged).map(({id,kind,cwd,status,at,sid,tag})=>
      ({id,tag,area:workspace(cwd),name:(titles.get(sid)||index?.get(sid)?.title)?.split('\n')[0].slice(0,80),agent:kind==='codex'?'Codex':'Claude',repository:path.basename(cwd).slice(0,64),status,at}))
    const names=new Map(items.map(x=>[x.id,x.name]))
    for(const row of live)row.name||=names.get(row.origin)
    let screenLocked
    if(desktop)try{screenLocked=command('/usr/sbin/ioreg',['-n','Root','-d1']).includes('"CGSSessionScreenIsLocked"=Yes')}catch{}
    return output({unchanged,indexIssue,screenLocked,items:[...live,...items.filter(x=>!live.some(y=>y.origin===x.id))],providers,unavailable})
  }
  if(records.length!==1)return output({unavailable:true,controls:[],events:[]})
  const {kind,cwd,file,sid,binding:stamp,status,exists}=records[0]
  if(kind==='claude'&&findClaudeTranscript(sid)!==file)throw Error('ambiguous session')
  const transcript=await readSession({kind,file,sid,stages:true,window:{streamArchive:true,receipts:request.background,clientId:request.operation==='queueCheck'?queueMessageId(request.key):undefined,before:request.before,limit:request.pinned?100:35}})
  const {events,lifecycle}=transcript
  const active=fs.existsSync(path.join(home,'.her-ssh',(kind==='claude'?'a-':'c-')+sid))?
    await remoteTask({op:'status',id:sid,engine:kind,thread:true}).catch(()=>null):null
  const codex=kind==='codex'&&providers.includes(kind)
  const socket=controlSocket??path.join(home,'.codex/app-server-control/app-server-control.sock')
  const owner=codex&&!active?.turn&&fs.existsSync(socket)?
    await codexOwner(codexRpc,socket,sid,undefined,request.operation==='observe'&&!request.before?events:undefined).catch(()=>null):null
  const lastUser=transcript.lastUser??events.findLast(x=>x.role==='user')
  const indexed=index?.get(sid)
  const windowTitle=r=>r?.name||titles.get(r?.id)||r?.title
  const title=windowTitle(indexed)
  // A subprocess may inherit Desktop's originator. Its exec transcript has no UI.
  const desktopThread=desktop&&codex&&!owner&&!active?.turn&&indexed?.originator==='Codex Desktop'&&indexed.source!=='exec'
  let locked=false,lockUnknown=false
  if(desktop&&codex&&process.platform==='darwin'){
    try{locked=command('/usr/sbin/ioreg',['-n','Root','-d1']).includes('"CGSSessionScreenIsLocked"=Yes')}
    catch{lockUnknown=true}
  }
  // An idle, completed thread may resume via the native RPC writer. Never
  // switch transports after submitting, or try to control a locked window.
  const completed=codex&&lifecycle?['task_complete','turn_aborted','task_failed'].includes(lifecycle.type):status==='done'
  const gui=desktopThread&&!locked&&!lockUnknown&&
    title&&lastUser&&available('cua-driver')&&[...index.values()].filter(r=>windowTitle(r)===title).length===1
  if(request.operation==='watch')return watchTranscript({kind,sid,file,after:request.after,title:gui?title:undefined,screen:desktopThread&&!lockUnknown?locked:undefined})
  const client=kind==='claude'&&!active?.turn&&clients.get(sid)
  let job,pane
  if(client&&['idle','busy','working'].includes(client.status)&&available('tmux')){
    try{
      if(client.kind==='bg'){
        const rows=JSON.parse(command('claude',['agents','--json'])).filter(r=>r.kind==='background'&&r.sessionId===sid)
        if(rows.length===1&&/^[a-f0-9]{8}$/.test(rows[0].id)&&rows[0].state!=='blocked')job=rows[0].id
      }else{
        const line=command('tmux',['list-panes','-a','-F','#{pane_id} #{pane_pid}']).split('\n').find(l=>l.endsWith(' '+client.pid))
        if(line&&/^%\d+ /.test(line))pane=line.split(' ')[0]
      }
    }catch{}
  }
  const native=claudeSocket(home,client)
  const terminal=job||pane
  const clientBusy=terminal||native?client.status!=='idle':gui&&(lifecycle?lifecycle.type==='task_started':status==='working')
  const turn=active?.turn??owner?.turn??(clientBusy?digest([sid,lastUser?.uid,client?.pid,lifecycle?.id]):undefined)
  const busy=!!turn||(!owner&&!gui&&!terminal&&!native&&(codex&&lifecycle?lifecycle.type==='task_started':status==='working'))
  const queueThread=desktop&&kind==='codex'&&!active?.turn&&
    indexed?.originator==='Codex Desktop'&&indexed.source!=='exec'&&uuid.test(sid)
  // The native API will accept messages for unloaded threads. Only advertise
  // it with a live per-thread owner, and repeat this check at execution.
  const consumer=queueThread&&request.operation!=='queueCheck'?codexReceiver({queueBin,codex,exists,lastUser,owner,home,sid,command}):undefined
  const canQueue=consumer==='present'
  const channel=active?.turn?'worker':owner?'server':gui?'desktop':native?'claude-channel':terminal?'terminal':'resume'
  // Streaming changes the file size. Bind live controls to a turn instead.
  const binding=digest([device,kind,sid,cwd,channel,turn,owner?.latest,
    native?.generation,terminal&&[client.pid,client.startedAt,terminal],gui&&title,channel==='resume'?(canQueue&&busy&&lifecycle?.id?[lifecycle.id,lastUser.uid]:stamp):null])
  const controls=native?(turn?(terminal?['add','redirect','pause']:['add']):['add','resume']):lockUnknown&&!owner&&!active?.turn?[]:turn?['add','redirect','pause']:
    owner||gui||terminal||exists&&completed&&providers.includes(kind)&&events.length?['add','resume']:[]
  if(!native&&controls[0]==='add'&&turn&&(gui||terminal))controls.shift()
  const activatable=consumer==='missing'&&!busy&&completed&&!lockUnknown
  if(request.operation==='activate'){
    if(!activatable||binding!==request.binding)return output({state:'unconfirmed'})
    const release=controlLease(path.join(tempRoot(),'her-control-'+digest(['desktop',home])))
    if(!release)return output({state:'unconfirmed'})
    try{
      return output(await activateDesktop({sid,deadline:request.deadline,receiver,command,rpc:codexRpc,
        options:{bin:queueBin,cwd:home,env:{...process.env,CODEX_HOME:path.join(home,'.codex')}}}))
    }finally{release()}
  }
  if(request.operation==='queueCheck'){
    if(!queueBin||!desktop||!codex||!uuid.test(sid))return output({state:'unknown'})
    const echo=transcript.echo??events.find(e=>e.role==='user'&&e.clientId===queueMessageId(request.key))
    if(echo)return output({state:'echo',uid:echo.uid,phase:echo.phase,round:echo.round})
    return output(await queueCodex(codexRpc,sid,request,{bin:queueBin,cwd:home,env:{...process.env,CODEX_HOME:path.join(home,'.codex')}}))
  }
  // Normal desktop messages never use GUI injection, steer or resume.
  // Explicit live interruption remains on the original control channel.
  if(queueThread){
    for(const action of ['add','resume']){
      const i=controls.indexOf(action)
      if(i>=0)controls.splice(i,1)
    }
  }
  if(canQueue)controls.push('queue')
  if(request.operation==='observe'){
    const total=transcript.total??events.length,end=request.before>0?Math.min(request.before,total):total
    const limit=request.pinned?100:35
    const access=native||owner||turn&&!gui||terminal?'attached':lockUnknown?'unknown':gui?'desktop':
      locked&&busy?'lockedBusy':controls.includes('add')?'resume':'readOnly'
    return output(bounded({access,consumer,activatable,...(client?{claudeConsumer:native?'registered':'missing'}:{}),screenLocked:desktop&&codex&&!lockUnknown?locked:undefined,capability:lockUnknown?'unknown':locked?'locked':gui?'desktop':owner||turn||terminal?'attached':controls.length?'resume':'readOnly',binding,historyId:digest([device,kind,sid,'v2']),controls,total,turn,busy,channel,before:transcript.before??Math.max(0,end-limit),
      receipts:transcript.receipts,events:transcript.total!=null?events:events.slice(Math.max(0,end-limit),end)}))
  }
  if(request.operation==='execute'&&request.deadline&&Date.now()>=request.deadline)
    return output({delivery:'rejected',reason:'timeout',receipt:'连接超时，未发送，请手动重试。'})
  if(request.operation==='execute'&&request.action==='queue'&&!canQueue)
    return output({delivery:'rejected',reason:'no_consumer',receipt:'未确认原会话能接收消息，未入队。请在 Mac 打开原会话后手动重试。'})
  if(request.operation==='execute'&&locked&&(!controls.includes(request.action)||binding!==request.binding))
    return output({delivery:'rejected',reason:'screen_locked',receipt:'Mac 已锁屏，控制通道已变化。未发送，请解锁后手动重试。'})
  if(request.operation!=='execute'||!controls.includes(request.action)||binding!==request.binding||
     (!turn&&!(canQueue&&busy&&lifecycle?.id&&request.action==='queue')&&request.last!==events.at(-1)?.uid)||request.busy!==busy||turn!==request.turn)return output({error:'stale'})
  if(request.action==='queue'){
    if(!canQueue||!Number.isSafeInteger(request.deadline)||!/^[-a-zA-Z0-9]{16,64}$/.test(request.key??''))return output({error:'stale'})
    return output(await queueCodex(codexRpc,sid,request,{bin:queueBin,cwd:home,env:{...process.env,CODEX_HOME:path.join(home,'.codex')}}))
  }
  if(kind==='claude'&&request.action!=='pause'&&(native||active?.turn)&&!validClaudeInput(request))
    return output({delivery:'rejected',receipt:'仅支持普通文本，未发送。'})
  if(native&&['add','resume'].includes(request.action))return output(await sendClaude(native,client,request,busy))
  const clientUserMessageId=request.key?queueMessageId(request.key):undefined
  if(owner){
    const value=await codexOwner(codexRpc,socket,sid,{...request,clientUserMessageId,latest:owner.latest})
    return output(value??{error:'stale'})
  }
  if(gui||terminal){
    const lock=path.join(tempRoot(),'her-control-'+digest(gui?['desktop',home]:['terminal',sid]))
    const release=controlLease(lock)
    if(!release)return output({delivery:'rejected',reason:'writer_busy',receipt:'控制通道正忙，未发送，请稍后手动重试。'})
    try{
      if(gui){
        const call=(tool,args)=>JSON.parse(execFileSync('cua-driver',['call',tool],{
          input:JSON.stringify(args),encoding:'utf8',timeout:4500,maxBuffer:8<<20,stdio:['pipe','pipe','ignore']}))
        const check=()=>{
          const recent=readSession({kind,file,sid,window:{}})
          if((recent.lastUser??recent.events.findLast(x=>x.role==='user'))?.uid!==lastUser.uid||
             recent.lifecycle?.type==='task_started'&&recent.lifecycle.id!==lifecycle?.id)throw Error('turn changed')
        }
        const anchor=events.findLast(x=>x.role==='user'&&!x.text.startsWith('<send_user_message_question_reply>'))?.text
        return output(await desktopControl({call,sid,title,request,anchor,check}))
      }
      const identity=()=>{
        const info=JSON.parse(fs.readFileSync(path.join(registryDir,client.pid+'.json'),'utf8'))
        if(info.sessionId!==sid||info.startedAt!==client.startedAt||!['idle','busy','working'].includes(info.status))throw Error()
        process.kill(client.pid,0)
        if(pane&&command('tmux',['display-message','-p','-t',pane,'#{pane_pid}']).trim()!==String(client.pid))throw Error()
        return {busy:info.status!=='idle'}
      }
      return output(await terminalControl({run:command,job,pane,request,identity,send:native?()=>sendClaude(native,client,request,false):undefined,previous:lastUser?.text}))
    }finally{release()}
  }
  if(turn){
    const receipt=await remoteTask({op:request.action,id:sid,engine:kind,thread:true,text:request.text,turn,clientUserMessageId})
    return output(receipt?.ok?{receipt:request.action==='pause'?'已请求中断当前轮次。':request.action==='redirect'?'已请求中断并调整方向。':'执行器已接收补充。'}:{error:'stale'})
  }
  const lock=path.join(tempRoot(),'her-session-'+digest([kind,sid]))
  const release=controlLease(lock)
  if(!release)return output({delivery:'rejected',reason:'writer_busy',receipt:'会话正忙，未发送，请稍后手动重试。'})
  process.once('exit',release)
  const stat=fs.statSync(file)
  if(digest([device,kind,sid,cwd,stat.dev,stat.ino,stat.size,stat.mtimeMs])!==stamp)return output({error:'stale'})
  const args=kind==='claude'?['-p','--resume',sid,'--strict-mcp-config','--settings',settings,
    '--output-format','stream-json','--verbose','--permission-mode','default']:undefined
  const first=await remoteTask({op:'start',id:crypto.randomUUID(),engine:kind,cwd,args,resume:sid,prompt:request.text,clientUserMessageId,ack:true},workerSource)
  if(codex&&first?.locked)return output({
    delivery:'rejected',reason:locked?'screen_locked':'writer_busy',
    receipt:locked?'Mac 正在锁屏，原会话由 Codex 桌面端占用。未发送，请解锁后重试。':'原会话由其他客户端占用，未发送。'
  })
  const msg=parse(first?.line)
  output({accepted:kind==='claude'?msg?.type==='system'&&msg.session_id===sid:msg?.type==='thread.started'&&msg.thread_id===sid})
}

// Standalone because this module is also sent over SSH.
function codexReceiver({queueBin,codex,exists,lastUser,owner,home,sid,command}){
  if(!queueBin||!codex||!exists||!lastUser)return 'unavailable'
  if(owner)return 'present'
  const writer=path.join(home,'.codex','thread-writer-locks',sid+'.lock')
  if(!fs.existsSync(writer))return 'missing'
  try{
    return /^ccodex$/m.test(command('/usr/sbin/lsof',['-nP','-a','-c','codex','-Fpc',writer]))?'present':'missing'
  }catch(e){return e.status===1?'missing':'unknown'}
}
