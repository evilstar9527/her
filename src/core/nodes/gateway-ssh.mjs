import {bounded,deliveryOutcome} from './session-provider.mjs'
import {macChannel} from './mac-channel.mjs'
import {log} from '../../infrastructure/util.mjs'
import {sshSession} from './ssh-sessions.mjs'
import {existsSync,readFileSync} from 'node:fs'
import {join,isAbsolute} from 'node:path'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {sshArgs,sshPath} from '../../tools/work/remote.mjs'
import {sessionStream} from '../../tasks/session-stream.mjs'
import {launch} from './launch.mjs'

const exec=promisify(execFile)
const validName=x=>typeof x==='string'&&/^[a-z][a-z0-9_-]{0,47}$/.test(x)
async function probe(machine,engine,signal){
  const cmd=sshPath+'command -v node >/dev/null'+(engine?' && command -v '+engine+' >/dev/null':'')
  await exec('/usr/bin/ssh',[...sshArgs(machine),cmd],{timeout:machine.fast?4200:16000,signal})
}

// The model can select a registered device, never an address, path or executable.
export function deviceRegistry(dir){
  const file=join(dir,'direct.json')
  if(!existsSync(file))return
  const profiles=JSON.parse(readFileSync(file,'utf8'))
  const routes=[],machines=new Map(),health=new Map(),sessions=[]
  for(const [device,m] of Object.entries(profiles)){
    if(!validName(device)||device==='gateway')throw Error('invalid device')
    const roots=m.roots??{[m.area]:m.cwd}
    const engines=m.engines??['claude']
    for(const [area,cwd] of Object.entries(roots)){
      if(!validName(area)||!isAbsolute(cwd)||!engines.length)throw Error('invalid workspace')
      for(const engine of engines){
        if(!['claude','codex'].includes(engine))throw Error('invalid engine')
        routes.push({device,area,engine,transport:'ssh',...(m.explicitEngines?.includes(engine)?{explicit:true}:{})})
      }
    }
    const aliases=[m.target,...(m.alternates??[])]
    if(aliases.some(x=>typeof x!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(x)))throw Error('invalid SSH alias')
    machines.set(device,aliases.map(target=>({target,roots,fast:m.pulse===true||m.agent===true,device,legacySessionIds:m.legacySessionIds===true,desktop:m.desktop===true,controlSocket:m.controlSocket,cwd:Object.values(roots)[0],sessions:m.sessions===true,
      namespace:m.namespace,includeHome:m.includeHome===true,nativeIndex:m.nativeIndex===true,
      configFile:join(dir,'ssh/config'),controlPath:join(dir,'..','.her','mux-'+target+'-%C')})))
    if(m.sessions)sessions.push(device)
  }
  if(!routes.length)throw Error('empty SSH registry')
  return {routes,sessions,health,machines,profiles,
    preferred:(area,engine)=>routes.find(r=>r.area===area&&(!engine||r.engine===engine)&&profiles[r.device].preferred===true)?.device,
  }
}
export function gatewaySSH(dir,check=probe,record=()=>{},session=sshSession){
  const registry=deviceRegistry(dir)
  if(!registry)return
  const {routes,sessions,health,machines,profiles,preferred}=registry
  const agents=new Map(),retry=new Map(),wakeups=new Map()
  function wake(device){
    retry.delete(device)
    wakeups.get(device)?.()
  }
  function startAgent(){
    const stops=sessions.filter(id=>profiles[id].desktop&&(profiles[id].agent||profiles[id].pulse)).map(startOne)
    return ()=>{for(const stop of stops)stop()}
  }
  function startOne(device){
    const agent=macChannel(undefined,1800,()=>{
      if(!profiles[device].pulse)return
      try{
        const {at,port}=JSON.parse(readFileSync(join(dir,'..','.her','voice','android-port.json'),'utf8'))
        if(Number.isSafeInteger(port)&&Number.isSafeInteger(at)&&Date.now()-at<1200000)return {port,at}
      }catch{}
    })
    agents.set(device,agent)
    let opening=false,next=0,wait=3000
    async function ensure(){
      if(agent.ready){wait=3000;next=0;return}
      if(opening||Date.now()<next)return
      next=Date.now()+wait
      wait=Math.min(30000,wait*2)
      opening=true
      try{agent.start(await prepare(device,undefined,true,true))}catch{}finally{opening=false}
    }
    wakeups.set(device,()=>{next=0;wait=3000;void ensure()})
    void ensure()
    const timer=setInterval(ensure,1500).unref()
    return ()=>{clearInterval(timer);agent.close();agents.delete(device);wakeups.delete(device)}
  }
  const probing=new Map(),engines=new Map(),preferredReads=new Map()
  function favor(device,machine){
    if(machine.fast)preferredReads.set(device,{machine,until:Date.now()+90000})
  }
  function engineHealth(device){
    return Object.fromEntries([...engines].filter(([,v])=>v.device===device)
      .map(([,v])=>[v.engine,{ready:v.ready,checkedAt:v.checkedAt,issue:v.issue}]))
  }
  function prepare(device,engine,read=false,background=false){
    const key=device+'/'+(engine||'')+(engine&&read?'/read':'')
    const fast=machines.get(device)?.[0]?.fast
    if(fast&&background&&!probing.has(key)&&retry.get(device)?.until>Date.now())
      return Promise.reject(Object.assign(Error('offline'),{category:'offline'}))
    if(!probing.has(key))probing.set(key,checkRoutes(device,engine,read).then(machine=>{
      retry.delete(device)
      if(engine)engines.set(key,{device,engine,ready:true,checkedAt:Date.now()})
      return machine
    },error=>{
      if(fast&&!engine&&error.category!=='runtime'){
        const count=Math.min(6,(retry.get(device)?.count??0)+1)
        retry.set(device,{count,until:Date.now()+Math.min(90000,3000*2**(count-1))})
      }
      if(engine)engines.set(key,{device,engine,ready:false,issue:health.get(device)?.issue,checkedAt:Date.now()})
      throw error
    }).finally(()=>probing.delete(key)))
    return probing.get(key)
  }
  async function checkRoutes(device,engine,read){
    if(engine&&!routes.some(r=>r.device===device&&r.engine===engine))throw Error('denied')
    const paths=machines.get(device)??[],at=Date.now()
    const stop=new AbortController()
    let machine
    try{
      // Only race read-only probes. A command is dispatched exactly once.
      const hint=read&&preferredReads.get(device)
      const ordered=hint?.until>at?[hint.machine,...paths.filter(p=>p!==hint.machine)]:paths
      machine=await Promise.any(ordered.map(async (path,i)=>{
        if(i&&paths[0].fast){
          await new Promise(resolve=>setTimeout(resolve,300))
          stop.signal.throwIfAborted()
        }
        await check(path,engine,stop.signal)
        return path
      }))
    }catch(error){
      const errors=error.errors??[]
      const issue=errors.some(e=>Number.isInteger(e.code)&&e.code>0&&e.code<255)?'runtime':
        errors.some(e=>e.killed)?'timeout':'ssh'
      if(health.get(device)?.issue!==issue)log('SSH check',device,issue)
      health.set(device,{...health.get(device),reachable:issue==='runtime',issue,checkedAt:Date.now()})
      if(paths.length)record(device,'ssh',issue==='runtime'?'ok':issue,Date.now()-at)
      preferredReads.delete(device)
      throw Object.assign(Error('offline'),{category:issue})
    }finally{stop.abort()}
    if(health.get(device)?.reachable===false)log('SSH recovered',device)
    health.set(device,{...health.get(device),issue:undefined,reachable:true,checkedAt:Date.now(),alternate:machine!==paths[0]})
    record(device,'ssh','ok',Date.now()-at)
    if(!engine&&!read)record(device,'route',machine===paths[0]?'direct':'alternate',Date.now()-at)
    return machine
  }
  function dispatch(device,min,request){
    const agent=agents.get(device)
    if(agent?.ready&&agent.status().protocol>=min)return agent.call(request)
  }
  const streams=new Map()
  return {
    routes,sessions,health,prepare,wake,startAgent,agentStatus:(device='mac')=>agents.get(device)?.status(),warm:()=>{for(const agent of agents.values())agent.warm()},pulses:sessions.filter(d=>profiles[d].pulse===true),
    engineHealth,
    activate:(id,binding,device)=>dispatch(device,146,{operation:'activate',id,binding,deadline:Date.now()+7000}),
    queueCheck:(id,key,cancel,device)=>dispatch(device,143,{operation:'queueCheck',id,key,cancel,deadline:Date.now()+8000}),
    receipts:(id,keys,device)=>dispatch(device,140,{operation:'receipts',id,keys}),
    receipt:(id,key,device)=>dispatch(device,139,{operation:'receipt',id,key}),
    async infer(args,prompt,signal){
      const targets=sessions.filter(id=>profiles[id].desktop===true&&profiles[id].inference!==false&&profiles[id].engines?.includes('codex'))
      if(targets.length!==1)throw Error('no unique desktop')
      const machine=await prepare(targets[0],'codex')
      signal.throwIfAborted()
      // Only fixed model flags cross the shell. All conversation data is stdin.
      const quote=x=>"'"+x.replaceAll("'","'\\''")+"'"
      const command=sshPath+'cd /tmp && HER_LLM=1 HER_JOB=1 codex '+args.map(quote).join(' ')
      const proc=exec('/usr/bin/ssh',[...sshArgs(machine),command],{timeout:24000,signal})
      proc.child.stdin.on('error',()=>{})
      proc.child.stdin.end(prompt)
      try{return (await proc).stdout}catch{throw Error('desktop inference unavailable')}
    },
    preferred,
    async call(device,request){
      if(!sessions.includes(device))throw Error('denied')
      const began=Date.now()
      const agent=agents.get(device)
      const kind=request.operation
      const write=kind==='execute'
      function observed(value,outcome,ms){
        if(!profiles[device].desktop)return
        if(kind==='observe'&&typeof value?.screenLocked==='boolean'){
          health.set(device,{...health.get(device),screenAt:Date.now(),screenLocked:value.screenLocked})
        }
        const locked=value?.screenLocked??request.locked??(health.get(device)?.screenLocked&&Date.now()-health.get(device).screenAt<45000)
        if(locked&&(kind==='observe'||write))record(device,write?'lockedWrite':'lockedRead',outcome,ms)
      }
      if(write&&request.action==='queue'&&!(agent?.ready&&agent.status().protocol>=141&&!request.source&&request.key&&Number.isSafeInteger(request.deadline))){
        observed(null,'rejected',0)
        record(device,'delivery','rejected',0)
        return {delivery:'rejected',reason:'offline',receipt:'Mac 排队通道不可用，未发送。'}
      }
      if(agent?.ready&&!request.source&&(!write||request.key&&Number.isSafeInteger(request.deadline))){
        const metric=write?'delivery':kind==='discover'?'directory':kind
        try{
          const result=await agent.call(request)
          const elapsed=Date.now()-began
          const issue=result?.indexIssue??result?.unavailable?.[0]
          const outcome=write?(deliveryOutcome(result)):
            kind==='discover'?issue??'ok':result?.unavailable?'unavailable':result?.missing?'missing':'ok'
          if(result?.deferred)return result
          retry.delete(device)
          observed(result,outcome,elapsed)
          if(!request.signal?.aborted)record(device,metric,outcome,elapsed)
          if(kind==='discover')health.set(device,{...health.get(device),reachable:true,checkedAt:Date.now(),
            directoryIssue:issue,unavailable:result.unavailable,scanMs:elapsed,screenLocked:result.screenLocked,
            screenAt:Date.now(),reused:result.unchanged.length})
          if(write)return {...(typeof result==='string'?{receipt:result}:result),timing:{ssh:0,control:elapsed,agent:true}}
          return result
        }catch(e){
          if(write&&e.message==='not-dispatched'){
            observed(null,'rejected',Date.now()-began)
            record(device,metric,'rejected',Date.now()-began)
            return {delivery:'rejected',reason:'offline',receipt:'未能确认 Mac 连接，未发送。请恢复连接后手动重试。'}
          }
          if(write){
            observed(null,e.message==='stale'?'rejected':'unknown',Date.now()-began)
            record(device,metric,e.message==='stale'?'rejected':'unknown',Date.now()-began)
            throw e
          }
          if(request.signal?.aborted||e.message==='stale')throw e
          record(device,'fallback',e.message,Date.now()-began)
          if(kind==='watch')request.notify({changed:true})
        }
      }
      let machine
      try{
        machine=await prepare(device,undefined,['observe','discover','watch'].includes(request.operation),!write&&request.background===true)
      }catch(error){
        if(write){
          observed(null,'rejected',Date.now()-began)
          record(device,'delivery','rejected',Date.now()-began)
        }
        throw error
      }
      async function otherPath(){
        const others=machines.get(device).filter(x=>x!==machine)
        if(!others.length)return
        const signal=AbortSignal.timeout(2500)
        return Promise.any(others.map(async path=>{await check(path,undefined,signal);return path})).catch(()=>undefined)
      }
      if(request.operation==='discover'&&!request.source){
        const at=Date.now()
        try{
          let data,selected=machine,firstIssue
          try{data=await session(machine,device,request)}
          catch(e){
            // A failed delta must restart as a full scan.
            if(!['transport','worker-timeout','worker-exit','invalid-response'].includes(e.message))throw e
            firstIssue=e.message
            selected=await otherPath()??machine
            data=await session(selected,device,{operation:'discover'})
          }
          favor(device,selected)
          const alternate=selected!==machines.get(device)[0]
          record(device,'route',alternate?'alternate':'direct',Date.now()-at)
          if(firstIssue)record(device,'fallback',firstIssue,Date.now()-at)
          const issue=data.indexIssue??data.unavailable[0]
          if(issue!==health.get(device)?.directoryIssue)log('session index',device,issue??'ok')
          record(device,'directory',issue??'ok',Date.now()-at)
          health.set(device,{...health.get(device),reachable:true,alternate,checkedAt:Date.now(),scanMs:Date.now()-at,
            directoryIssue:issue,unavailable:data.unavailable,screenLocked:data.screenLocked,screenAt:Date.now(),reused:data.unchanged.length})
          return {...data,alternate,firstIssue}
        }catch(e){
          preferredReads.delete(device)
          const cause=['worker-timeout','transport','worker-exit','invalid-response'].includes(e.message)?e.message:'scan'
          record(device,'directory',cause,Date.now()-at)
          log('SSH directory failed',device,cause,Date.now()-at)
          health.set(device,{...health.get(device),directoryIssue:cause,scanMs:Date.now()-at})
          throw e
        }
      }
      if(!request.source&&request.operation==='execute'){
        const start=Date.now()
        if(start>=request.deadline){
          record(device,'delivery','rejected',start-began)
          return {delivery:'rejected',reason:'timeout',receipt:'连接超时，未发送，请手动重试。'}
        }
        try{
          const reply=await session(machine,device,request)
          observed(reply,deliveryOutcome(reply),Date.now()-start)
          record(device,'delivery',deliveryOutcome(reply),Date.now()-start)
          if(!request.key||!reply)return reply
          return {...(typeof reply==='string'?{receipt:reply}:reply),timing:{ssh:start-began,control:Date.now()-start,alternate:machine!==machines.get(device)[0]}}
        }catch(e){
          observed(null,e.message==='stale'?'rejected':'unknown',Date.now()-start)
          record(device,'delivery',e.message==='stale'?'rejected':'unknown',Date.now()-start)
          throw e
        }
      }
      async function read(machine){
        if(!request.source)return request.operation==='watch'?sshSession(machine,device,request):session(machine,device,request)
        const {sid,kind}=request.source
        if(!['observe','watch'].includes(request.operation)||request.source.device!==device||!request.id.startsWith('work:')||
          !/^[a-f0-9-]{36}$/i.test(sid)||!['codex','claude'].includes(kind))throw Error('denied')
        if(request.operation==='watch')return sshSession(machine,device,request)
        const key=[device,machine.target,kind,sid].join(':')
        if(!streams.has(key)){
          if(streams.size>=8)streams.delete(streams.keys().next().value)
          streams.set(key,sessionStream({work:()=>({sid,kind,ssh:machine})}))
        }
        return bounded(await streams.get(key).page(request.id,request.before))
      }
      if(!['observe','watch'].includes(kind))return read(machine)
      let path=machine
      try{
        let value
        try{value=await read(path)}
        catch(e){
          if(!machine.fast||request.signal?.aborted||!['transport','worker-timeout','worker-exit','invalid-response'].includes(e.message))throw e
          path=await otherPath()
          if(!path||request.signal?.aborted)throw e
          record(device,'fallback',e.message,Date.now()-began)
          if(kind==='watch')request.notify({changed:true})
          value=await read(path)
        }
        if(!request.signal?.aborted){
          if(value?.deferred)return value
          const outcome=value?.unavailable?'unavailable':value?.missing?'missing':'ok'
          if(outcome==='ok')favor(device,path)
          record(device,'route',path!==machines.get(device)[0]?'alternate':'direct',Date.now()-began)
          observed(value,outcome,Date.now()-began)
          record(device,kind,outcome,Date.now()-began)
        }
        return value
      }catch(e){
        if(!request.signal?.aborted){
          preferredReads.delete(device)
          observed(null,'unavailable',Date.now()-began)
          record(device,kind,e.message,Date.now()-began)
        }
        throw e
      }
    },
    start(machine,m,send){
      if(!machines.get(m.device)?.includes(machine)||!routes.some(r=>r.device===m.device&&r.engine===m.engine&&r.area===m.area))
        throw Error('denied')
      const reconnect=machine.fast?()=>prepare(m.device):undefined
      return launch({...machine,cwd:machine.roots[m.area]},m,send,undefined,reconnect)
    }
  }
}
