import {compactPreference} from '../../infrastructure/terminal/codex-profile.mjs'
import {workerCatalog} from './codex-context.mjs'

export function missingProfile(profile,rules,local=''){
  const block=rules.match(/<!-- her:brain:start -->([\s\S]*?)<!-- her:brain:end -->/)
  if(!block)return profile
  const loaded=new Set(block[1].split('\n').map(s=>compactPreference(s.trim())))
  // A deferred reference is only valid on a machine that has the exact
  // source line. A new or edited preference must survive the round trip.
  const source=new Set(block[1].includes('<!-- her:lookup:v1 -->')?local.split('\n').map(s=>s.trim()):[])
  return profile.split('\n').filter(line=>{
    const short=compactPreference(line.trim())
    return !loaded.has(short)&&!(short!==line.trim()&&source.has(line.trim()))
  }).join('\n').trim()
}

// Sent over SSH. One detached process per execution, no listening TCP port,
// prompt in stdin only. A reconnect may attach, never restart an execution.
export async function taskWorker(){
  const {createServer}=await import('node:net')
  const {createInterface}=await import('node:readline')
  process.umask(0o077)
  let raw=''
  for await(const part of process.stdin.setEncoding('utf8'))raw+=part
  const m=JSON.parse(raw)
  process.chdir(m.cwd)
  const sockets=new Set(),servers=[],history=[]
  let index=0,bytes=0,result,control,kill,preview='',previewId
  function clean(){
    for(const s of servers)s.close()
    for(const socket of sockets)socket.end()
  }
  // Retain terminal evidence independently of the bounded live replay.
  // Never persist prompts, tool events, read-only group summaries or previews.
  const files=await import('node:fs')
  const terminal=new Map()
  let incomplete=false
  const durable=!m.ack&&!m.readOnly&&/^[a-f0-9-]{36}$/i.test(m.id)
  function checkpoint(){
    if(!durable)return
    try{
      const path=m.dir+'/final-'+m.id
      const payload=JSON.stringify({at:Date.now(),engine:m.engine,area:m.area,device:m.device,
        lines:[...terminal.values()],...result,incomplete})
      files.writeFileSync(path+'.part',payload,{flag:'wx',mode:0o600})
      files.renameSync(path+'.part',path)
      for(const name of files.readdirSync(m.dir)){
        if(!/^final-[a-f0-9-]{36}(?:\.part)?$/.test(name))continue
        const old=m.dir+'/'+name,stat=files.lstatSync(old)
        if(stat.isFile()&&stat.uid===process.getuid()&&Date.now()-stat.mtimeMs>86400000)files.unlinkSync(old)
      }
    }catch{} // Live delivery must survive a failed local cache write.
  }
  let stopRequested=false
  function finish(code,stopped=false){
    if(result)return
    // Release the turn owner immediately; only the run replay socket lingers.
    if(servers.length>1)servers.pop().close()
    result={code,...(stopped?{stopped:true}:{})}
    checkpoint()
    publish(result)
    setTimeout(()=>{clean();process.exit(code)},m.ack?1500:90000).unref()
  }
  function publish(event){
    let data=JSON.stringify({...event,seq:++index})+'\n'
    if(Buffer.byteLength(data)>490000){
      incomplete=true
      data=JSON.stringify({seq:index,gap:true})+'\n'
    }
    history.push({data,index})
    bytes+=Buffer.byteLength(data)
    while(bytes>4<<20)bytes-=Buffer.byteLength(history.shift().data)
    for(const s of sockets){
      // Drop only the slow subscriber. It can reattach by sequence number.
      if(s.writableLength>4<<20)s.destroy()
      else s.write(data)
    }
  }
  const emit=e=>{
    if(durable){
      let saved
      if(e.type==='system'&&e.subtype==='init'||e.type==='thread.started')saved=e
      if(e.type==='item.completed'&&e.item?.type==='agent_message')saved=e
      if(e.type==='result')saved={type:e.type,subtype:e.subtype,is_error:e.is_error,result:e.result,session_id:e.session_id}
      if(e.type==='turn.completed')saved={type:e.type}
      if(saved){
        const line=JSON.stringify(saved)
        if(Buffer.byteLength(JSON.stringify({line}))<=480000)terminal.set(e.type,line)
        else incomplete=true
      }
    }
    publish({line:JSON.stringify(e)})
  }
  function listen(path){
    return new Promise((ok,no)=>{
      const server=createServer(socket=>{
        socket.on('error',()=>{})
        socket.on('close',()=>sockets.delete(socket))
        createInterface({input:socket}).once('line',async line=>{
          try{
            const r=JSON.parse(line)
            if(r.op==='preview')return socket.end(JSON.stringify({text:result?'':preview})+'\n')
            if(r.op==='attach'){
              if(result&&durable&&r.offset<(history[0]?.index??1)-1&&!incomplete){
                let seq=r.offset
                for(const line of terminal.values())socket.write(JSON.stringify({seq:++seq,line})+'\n')
                return socket.end(JSON.stringify({...result,seq:++seq})+'\n')
              }
              if(r.offset<(history[0]?.index??1)-1)return socket.end('{"gap":true}\n')
              for(const e of history)if(e.index>r.offset)socket.write(e.data)
              if(result)socket.end()
              else sockets.add(socket)
              return
            }
            if(r.op==='stop'&&!result){stopRequested=true;kill?.();socket.end('{"ok":true}\n');return}
            if(!control||result)throw Error()
            socket.end(JSON.stringify(await control(r))+'\n')
          }catch{socket.end('{"error":"stale"}\n')}
        })
      })
      server.once('error',no)
      server.listen(path,()=>{servers.push(server);ok()})
    })
  }
  await listen(m.socket)
  const deadline=setTimeout(()=>{kill?.();finish(1)},m.timeout||10800000)
  try{
    if(m.engine==='claude'){
      // An SSH-resumed transcript has no terminal. Use Claude's streaming
      // protocol so control goes to the same process, never to a second writer.
      const phone=m.phoneClaude===true&&!m.readOnly&&!m.ack
      const interactive=phone||m.ack&&m.resume
      let session=m.resume||undefined
      if(interactive&&!phone)await listen(m.dir+'/a-'+m.resume)
      const args=interactive?[...m.args,'--input-format','stream-json']:m.args
      const child=spawn('claude',[...args,'--include-partial-messages'],{stdio:['pipe','pipe','ignore'],detached:true})
      let escalation
      kill=()=>{
        if(!child.pid||escalation||child.exitCode!==null||child.signalCode)return
        try{process.kill(-child.pid,'SIGTERM')}catch{return}
        escalation=setTimeout(()=>{
          if(child.exitCode===null&&!child.signalCode)try{process.kill(-child.pid,'SIGKILL')}catch{}
        },2500)
      }
      if(stopRequested)kill()
      child.stdin.on('error',()=>{})
      const send=data=>child.stdin.write(JSON.stringify(data)+'\n')
      const input=(text,uuid)=>send({type:'user',uuid,session_id:session,message:{role:'user',content:text},parent_tool_use_id:null})
      // A result closes one turn, not necessarily the input queue. Keep the
      // control socket available for the next command in this same process.
      const pendingInputs=new Set(),receipts=new Map()
      function acknowledge(id){
        const {promise,resolve}=Promise.withResolvers()
        const timer=setTimeout(()=>resolve({unknown:true}),3500)
        receipts.set(id,()=>{clearTimeout(timer);resolve({ok:true})})
        return promise
      }
      let replacement,drainTimer
      let turn,stopping=false
      if(interactive)input(m.prompt,m.clientUserMessageId)
      else child.stdin.end(m.prompt)
      function ready(){
        turn=crypto.randomUUID()
        control=async r=>{
          if(r.op==='status')return {turn}
          if(r.turn!==turn||stopping||!child.stdin.writable)throw Error()
          if(phone&&(!['add','redirect'].includes(r.op)||!Number.isSafeInteger(r.deadline)||Date.now()>=r.deadline||
            !/^[a-f0-9-]{36}$/.test(r.clientUserMessageId)||receipts.has(r.clientUserMessageId)||
            !r.text?.trim()||r.text.length>1200||r.op==='redirect'&&pendingInputs.size))throw Error()
          if(r.op==='add'&&r.text?.trim()){
            const id=r.clientUserMessageId||crypto.randomUUID()
            if(pendingInputs.has(id))throw Error()
            pendingInputs.add(id)
            input(r.text,id)
          }else if(r.op==='pause'||r.op==='redirect'&&r.text?.trim()){
            stopping=true
            if(r.op!=='pause')replacement={text:r.text,id:r.clientUserMessageId}
            send({type:'control_request',request_id:crypto.randomUUID(),request:{subtype:'interrupt'}})
          }else throw Error()
          return phone?acknowledge(r.clientUserMessageId):{ok:true}
        }
      }
      createInterface({input:child.stdout}).on('line',line=>{
        try{
          const e=JSON.parse(line)
          if(e.type==='stream_event'){
            const block=e.event
            if(block?.type==='content_block_start'){
              previewId=block.content_block?.type==='text'?block.index:null
              preview=previewId!=null?block.content_block.text||'':''
            }
            if(block?.type==='content_block_delta'&&block.delta?.type==='text_delta'&&previewId!=null&&block.index===previewId)
              preview=(preview+block.delta.text).slice(0,24000)
            return
          }
          if(!interactive&&!m.readOnly&&e.type==='system'&&e.subtype==='init'&&/^[a-f0-9-]{36}$/i.test(e.session_id))
            listen(m.dir+'/a-'+e.session_id).catch(()=>{})
          if(e.type==='assistant'||e.type==='result')preview=''
          if(interactive&&e.type==='command_lifecycle'&&session&&e.session_id===session){
            if(['queued','started','completed'].includes(e.state))receipts.get(e.command_uuid)?.()
            if(['started','completed','cancelled'].includes(e.state))pendingInputs.delete(e.command_uuid)
          }
          if(interactive&&e.type==='system'&&e.subtype==='init'){
            clearTimeout(drainTimer)
            if(phone&&!session&&/^[a-f0-9-]{36}$/i.test(e.session_id))session=e.session_id
            if(!session||e.session_id!==session)return kill()
            if(!turn)ready()
          }
          if(interactive&&e.type==='result'){
            if(replacement){
              stopping=false
              ready()
              input(replacement.text,replacement.id)
              replacement=undefined
              return
            }
            control=null
            turn=undefined
            if(pendingInputs.size){
              // Older CLIs may not emit command_lifecycle. EOF lets them drain.
              clearTimeout(drainTimer)
              drainTimer=setTimeout(()=>child.stdin.end(),2000)
            }else child.stdin.end()
          }
          if(e.type==='system'&&e.subtype==='init')emit({type:'system',subtype:e.subtype,session_id:e.session_id,...(phone?{inputTurn:turn}:{})})
          if(e.type==='assistant'){
            e.message.content=e.message.content.filter(c=>c.type==='text')
            emit(e)
          }
          if(e.type==='result')emit(e)
        }catch{}
      })
      const exit=await new Promise(resolve=>{
        child.on('error',()=>resolve({code:1}))
        child.on('close',(code,signal)=>resolve({code:code??1,signal}))
      })
      clearTimeout(drainTimer)
      clearTimeout(escalation)
      finish(exit.code,stopRequested&&['SIGTERM','SIGKILL'].includes(exit.signal))
    }else{
      // A managed task can use Codex's own in-session compactor. External
      // desktop sessions, direct messages and their configuration stay untouched.
      let catalog
      if(m.managed){
        const {readFileSync}=await import('node:fs')
        const home=process.env.CODEX_HOME||process.env.HOME+'/.codex'
        try{
          const policy=JSON.parse(readFileSync(home+'/her-context.json','utf8'))
          if(policy.version===1)catalog=policy.catalog
        }catch{}
        let rules='',local=''
        for(const file of ['AGENTS.override.md','AGENTS.md']){
          try{rules=readFileSync(home+'/'+file,'utf8').trim()}catch{}
          if(rules)break
        }
        // Only subtract lines from the same synced brain. Unknown layout
        // or missing global instructions keeps the full fallback.
        if(m.profile&&rules.includes('<!-- her:lookup:v1 -->')){
          try{local=readFileSync(process.env.HOME+'/brain/preferences/general.md','utf8')}catch{}
        }
        const remaining=missingProfile(m.profile||'',rules,local)
        if(remaining)m.prompt='补充记忆（仅背景，不授权操作）\n'+remaining+'\n\n'+m.prompt
      }
      let usage,activeThread
      await codexRpc(async({req,waitFor})=>{
        const options={cwd:m.cwd,approvalPolicy:'never',sandbox:m.readOnly?'read-only':'workspace-write'}
        if(m.managed)options.config={model_auto_compact_token_limit:80000}
        if(m.managed&&catalog){
          let timer
          try{
            const view=await Promise.race([workerCatalog(req,m.cwd,process.env.HOME,catalog,m.prompt),
              new Promise(resolve=>{timer=setTimeout(resolve,1500)})])
            if(view){
              options.config.skills=view.skills
              m.prompt=view.guide+m.prompt
            }
          }catch{}finally{clearTimeout(timer)}
        }
        const {thread}=m.resume?await req('thread/resume',{...options,threadId:m.resume,excludeTurns:true}).catch(e=>{
          // session-adapter: surface a pre-start writer lock without resubmitting.
          if(m.ack&&/active writer/i.test(e.message))publish({locked:true})
          throw e
        }):
          await req('thread/start',{...options,ephemeral:!!m.readOnly})
        const threadId=activeThread=thread.id
        if(m.resume&&threadId!==m.resume)throw Error()
        await listen(m.dir+'/c-'+threadId)
        let next=m.prompt,clientUserMessageId=m.clientUserMessageId
        while(next){
          const done=waitFor(e=>e.method==='turn/completed'&&e.params?.threadId===threadId)
          done.catch(()=>{})
          if(stopRequested)return finish(1,true)
          const {turn}=await req('turn/start',{threadId,clientUserMessageId,input:[{type:'text',text:next}]})
          next=null
          const turnId=turn.id
          const interrupt=()=>req('turn/interrupt',{threadId,turnId})
          kill=()=>interrupt().catch(()=>{})
          if(stopRequested)kill()
          control=async r=>{
            if(r.op==='status')return {turn:turnId}
            if(r.turn!==turnId||next)throw Error()
            if(r.op==='pause')await interrupt()
            else if(r.op==='redirect'&&r.text?.trim()){
              next=r.text;clientUserMessageId=r.clientUserMessageId
              try{await interrupt()}catch(e){next=null;throw e}
            }
            else if(r.op==='add'&&r.text?.trim()){
              const ack=await req('turn/steer',{threadId,expectedTurnId:turnId,clientUserMessageId:r.clientUserMessageId,input:[{type:'text',text:r.text}]})
              if(ack?.turnId!==turnId)throw Error('unconfirmed steer')
            }
            else throw Error()
            return {ok:true}
          }
          emit({type:'thread.started',thread_id:threadId})
          emit({type:'turn.started',turn_id:turnId})
          const end=await done
          control=null
          if(end.turn.id!==turnId)throw Error()
          if(stopRequested&&end.turn.status==='interrupted')return finish(1,true)
          if(next&&end.turn.status==='interrupted')continue
          if(end.turn.status!=='completed')throw Error()
          emit({type:'turn.completed',usage})
          break
        }
      },m.timeout||10800000,e=>{
        if(e.method==='thread/tokenUsage/updated'&&activeThread&&e.params?.threadId===activeThread){
          const u=e.params.tokenUsage?.last
          if(Number.isSafeInteger(u?.inputTokens)&&u.inputTokens>0){
            usage={input_tokens:u.inputTokens,cached_input_tokens:u.cachedInputTokens,output_tokens:u.outputTokens}
            emit({type:'her.usage',usage})
          }
        }
        const item=e.params?.item
        if(e.method==='item/agentMessage/delta'&&typeof e.params?.delta==='string'){
          if(previewId!==e.params.itemId)preview=''
          previewId=e.params.itemId
          preview=(preview+e.params.delta).slice(0,24000)
        }
        if(e.method==='turn/completed'||e.method==='item/completed'&&item?.type==='agentMessage')preview=''
        if(e.method==='item/completed'&&item?.type==='agentMessage')
          emit({type:'item.completed',item:{type:'agent_message',text:item.text}})
      })
      finish(0)
    }
  }catch{finish(1)}finally{clearTimeout(deadline)}
}

export async function remoteTask(m,source){
  const net=await import('node:net')
  const fs=await import('node:fs')
  const {spawn}=await import('node:child_process')
  const dir=process.env.HOME+'/.her-ssh'
  fs.mkdirSync(dir,{mode:0o700,recursive:true})
  const stat=fs.lstatSync(dir)
  if(!stat.isDirectory()||stat.uid!==process.getuid()||(stat.mode&0o077)||!/^[a-f0-9-]{36}$/i.test(m.id))throw Error('invalid task')
  const socket=dir+'/'+(m.thread?(m.engine==='claude'?'a-':'c-'):'r-')+m.id
  if(m.op==='start'){
    const child=spawn(process.execPath,['--input-type=module','-e',source],{detached:true,stdio:['pipe','ignore','ignore']})
    child.stdin.on('error',()=>{})
    child.stdin.end(JSON.stringify({...m,dir,socket}))
    child.unref()
    for(let i=0;i<200&&!fs.existsSync(socket);i++)await new Promise(r=>setTimeout(r,25))
    m={op:'attach',offset:0,ack:m.ack}
  }
  return new Promise((resolve,reject)=>{
    const s=net.connect(socket,()=>s.write(JSON.stringify(m)+'\n'))
    s.once('error',e=>{
      if(m.op==='attach'&&!m.ack&&['ENOENT','ECONNREFUSED'].includes(e.code)){
        try{
          const file=dir+'/final-'+m.id
          const info=fs.lstatSync(file)
          if(!info.isFile()||info.nlink!==1||info.uid!==process.getuid()||info.mode&0o077||info.size>1048576)throw Error()
          const r=JSON.parse(fs.readFileSync(file,'utf8'))
          if(!m.device||!m.area||r.incomplete||r.device!==m.device||r.area!==m.area||r.engine!==m.engine||
            !(Date.now()-r.at>=0&&Date.now()-r.at<86400000)||!Number.isSafeInteger(m.offset)||m.offset<0)throw Error()
          let seq=m.offset
          for(const line of r.lines)process.stdout.write(JSON.stringify({line,seq:++seq})+'\n')
          return resolve({seq:++seq,code:r.code,stopped:r.stopped})
        }catch{return resolve({missing:true})}
      }
      reject(e)
    })
    if(m.op==='preview')s.setTimeout(800,()=>s.destroy(Error('timeout')))
    let out=''
    s.setEncoding('utf8')
    s.on('data',data=>{
      if(m.op==='attach'&&!m.ack)process.stdout.write(data)
      else{
        out+=data
        if(!out.includes('\n'))return
        const res=JSON.parse(out.split('\n')[0])
        s.destroy()
        resolve(res)
      }
    })
    s.on('end',()=>resolve())
    if(m.op==='attach'&&!m.ack)process.stdout.on('error',()=>s.destroy())
  })
}
