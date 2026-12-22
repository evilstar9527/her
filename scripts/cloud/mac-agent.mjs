// launchd user agent. SSH stdio is the only bridge to this private socket.
import {createServer,connect} from 'node:net'
import {spawn,execFileSync,execFile} from 'node:child_process'
import {createHash} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {release} from 'node:os'
import {lstatSync,statSync,writeFileSync,readFileSync,renameSync} from 'node:fs'
import {join} from 'node:path'
import {createInterface} from 'node:readline'
import {pathToFileURL} from 'node:url'

export function validPortHint(x,now){
  return Number.isSafeInteger(x?.port)&&(x.port===0||x.port>=1024&&x.port<=65535)&&
    Number.isSafeInteger(x.at)&&x.at<=now+5000&&x.at>=now-1200000
}
export function allowed(r){
  if(!r||r.source)return false
  if(r.operation==='discover')return !r.id
  if(!/^(codex|claude|herdr):[a-f0-9]{12}$/.test(r.id))return false
  if(r.operation==='activate')return r.id.startsWith('codex:')&&/^[a-f0-9]{64}$/.test(r.binding??'')&&
    Number.isSafeInteger(r.deadline)&&r.deadline>Date.now()&&r.deadline<=Date.now()+15000&&!r.text
  if(r.operation==='queueCheck')return r.id.startsWith('codex:')&&typeof r.cancel==='boolean'&&
    /^[-a-zA-Z0-9]{16,64}$/.test(r.key??'')&&Number.isSafeInteger(r.deadline)&&r.deadline<=Date.now()+15000
  if(r.operation==='receipts')return Array.isArray(r.keys)&&r.keys.length<=32&&r.keys.every(k=>typeof k==='string'&&/^[-a-zA-Z0-9]{16,64}$/.test(k))
  if(r.operation==='receipt')return /^[-a-zA-Z0-9]{16,64}$/.test(r.key??'')
  return ['observe','watch'].includes(r.operation)||r.operation==='execute'&&
    (['add','pause','redirect','resume'].includes(r.action)||r.action==='queue'&&r.id.startsWith('codex:'))&&typeof r.text==='string'&&
    r.text.trim().length>0&&r.text.length<=1200&&/^[-a-zA-Z0-9]{16,64}$/.test(r.key??'')&&
    Number.isSafeInteger(r.deadline)&&r.deadline<=Date.now()+15000
}
export function ledger(db){
  db.exec('CREATE TABLE IF NOT EXISTS receipt (id TEXT PRIMARY KEY, at INTEGER, state TEXT)')
  db.exec('CREATE TABLE IF NOT EXISTS native_queue (id TEXT PRIMARY KEY, submission TEXT)')
  const bind=db.prepare('INSERT OR IGNORE INTO native_queue VALUES(?,?)')
  const native=db.prepare('SELECT submission FROM native_queue WHERE id=?')
  const put=db.prepare("INSERT OR IGNORE INTO receipt VALUES(?,?,'unknown')")
  const get=db.prepare('SELECT state FROM receipt WHERE id=?')
  const set=db.prepare('UPDATE receipt SET state=? WHERE id=?')
  db.prepare('DELETE FROM receipt WHERE at<?').run(Date.now()-30*86400000)
  db.exec('DELETE FROM native_queue WHERE id NOT IN (SELECT id FROM receipt)')
  const digest=r=>createHash('sha256').update(r.id+'/'+r.key).digest('hex')
  return {
    status(r){return get.get(digest(r))?.state},
    reserve(r){const id=digest(r);return put.run(id,Date.now()).changes?null:get.get(id).state},
    queueId(r){return native.get(digest(r))?.submission},
    finish(r,state,q){if(q)bind.run(digest(r),q);set.run(state,digest(r))}
  }
}
// Persist only successful isolated probes. A different binary, protocol,
// worker, node runtime or OS invalidates the record before the next write.
export function compatibilityStore(dir,files){
  const file=join(dir,'queue-verified.json')
  function stamp(){
    const identity=files.map(f=>{
      const s=statSync(f,{bigint:true})
      return [f,s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(':')
    })
    return createHash('sha256').update(JSON.stringify([146,process.version,process.arch,release(),identity])).digest('hex')
  }
  function load(key){
    try{
      const meta=lstatSync(file)
      if(!meta.isFile()||meta.uid!==process.getuid()||meta.mode&0o077||meta.size>1024)return
      const x=JSON.parse(readFileSync(file,'utf8'))
      if(x.key===key&&[x.cli,x.desktop].every(v=>typeof v==='string'&&/^[a-zA-Z0-9.+-]{1,60}$/.test(v)))
        return {cli:x.cli,desktop:x.desktop,queue:true,cached:true}
    }catch{}
  }
  function save(key,{cli,desktop}){
    if(stamp()!==key)return
    const tmp=file+'.'+process.pid+'.'+Date.now()
    writeFileSync(tmp,JSON.stringify({key,cli,desktop,at:Date.now()}),{mode:0o600,flag:'wx'})
    renameSync(tmp,file)
  }
  return {stamp,load,save}
}
function codexCapabilities(dir){
  const app='/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'
  const mode=join(import.meta.dirname,'queue-mode')
  const bin=readFileSync(mode,'utf8')==='desktop'?app:'/opt/homebrew/bin/codex'
  const probe=join(import.meta.dirname,'probe.mjs')
  const {stamp,load,save}=compatibilityStore(dir,[bin,app,mode,probe,join(import.meta.dirname,'worker.mjs'),process.execPath])
  let fingerprint,current={queue:false},running=false,retry=0,misses=0
  const run=(file,args,timeout=3000)=>new Promise((resolve,reject)=>{
    execFile(file,args,{timeout,maxBuffer:32768},(e,out)=>e?reject(e):resolve(out.trim().split(' ').at(-1)))
  })
  return ()=>{
    let next
    try{next=stamp()}catch{fingerprint=null;return {queue:false}}
    if(next!==fingerprint&&!running){
      fingerprint=next
      retry=misses=0
      current=load(next)??{queue:false}
    }
    if(!current.queue&&!running&&Date.now()>=retry){
      running=true
      current={queue:false,checking:true}
      void (async()=>{
        try{
          const cli=await run(bin,['--version']),desktop=await run(app,['--version'])
          await run(process.execPath,[probe,app,bin,'--stdio','--beta','--worker','--cancel'],32000)
          await run(process.execPath,[probe,app,bin,'--stdio','--beta','--worker','--idle','--activate'],48000)
          if(stamp()!==next)throw Error('changed')
          current={cli,desktop,queue:true}
          try{save(next,current)}catch{} // Read-only disk: keep this verified process live.
        }catch{
          current={queue:false}
          retry=Date.now()+Math.min(3600000,60000*2**Math.min(6,misses++))
        }finally{running=false}
      })()
    }
    return next===fingerprint?current:{queue:false,checking:running}
  }
}
function serve(dir){
  const capabilities=codexCapabilities(dir)
  process.umask(0o077)
  process.env.PATH=process.env.HOME+'/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin'
  const receipts=ledger(new DatabaseSync(join(dir,'receipts.sqlite')))
  const writers=new Set()
  let active=0,workers=0,workerMs=0,probes=0,workerCpuMs=0,peakKiB=0
  const path=join(dir,'agent-'+process.pid+'.sock')
  const listeners=new Set()
  let power,wirelessAt=0
  // Notifications only. No wake lock or polling. Session writes still
  // check ioreg and the target's writer independently of these hints.
  const monitor=spawn(join(import.meta.dirname,'mac-power'),['--power'],{stdio:['pipe','pipe','ignore']})
  monitor.on('error',()=>{})
  createInterface({input:monitor.stdout}).on('line',value=>{
    if(!['locked','unlocked','sleep','awake'].includes(value))return
    power=value
    for(const send of listeners)send({power})
  })
  monitor.on('close',()=>{power=undefined})
  const server=createServer(socket=>{
    socket.on('error',()=>socket.destroy())
    const jobs=new Map()
    socket.on('close',()=>{for(const stop of jobs.values())stop()})
    const send=data=>{
      if(socket.destroyed)return
      if(socket.writableLength>3000000)return socket.destroy()
      socket.write(JSON.stringify(data)+'\n')
    }
    listeners.add(send)
    socket.once('close',()=>listeners.delete(send))
    send({hello:139,protocol:146,power,codex:capabilities(),profile:readFileSync(join(dir,'profile'),'utf8')})
    let buf=''
    socket.setEncoding('utf8')
    socket.on('data',part=>{
      buf+=part
      let end
      while((end=buf.indexOf('\n'))>=0){
        if(end>180000)return socket.destroy()
        try{handle(JSON.parse(buf.slice(0,end)))}catch{return socket.destroy()}
        buf=buf.slice(end+1)
      }
      if(buf.length>180000)socket.destroy()
    })
    function handle({n,r,cancel,ping,wireless}){
      if(ping){
        if(validPortHint(wireless,Date.now())&&wireless.at>wirelessAt){
          const file=join(process.env.HOME,'.her/voice/android-port.json')
          try{
            writeFileSync(file+'.agent',JSON.stringify({port:wireless.port,at:wireless.at}),{mode:0o600})
            renameSync(file+'.agent',file)
            wirelessAt=wireless.at
          }catch{}
        }
        let maintenance
        try{
          const {status,checkedAt}=JSON.parse(readFileSync(join(process.env.HOME,'.her/voice/android-health.json'),'utf8'))
          if(Number.isSafeInteger(checkedAt)&&Math.abs(Date.now()-checkedAt)<180000)
            maintenance={checkedAt,state:status==='offline'?'offline':status==='healthy'?'healthy':'checking'}
        }catch{}
        const cpu=process.cpuUsage()
        return send({pong:Number.isSafeInteger(ping)?ping:true,maintenance,codex:capabilities(),usage:{uptime:Math.floor(process.uptime()),
          cpuMs:Math.round((cpu.user+cpu.system)/1000),workers,workerMs,workerCpuMs,peakKiB,probes:++probes}})
      }
      if(!Number.isSafeInteger(n))return socket.destroy()
      if(cancel)return jobs.get(n)?.()
      if(!allowed(r)||jobs.has(n))return send({n,error:'stale'})
      if(r.operation==='receipts')return send({n,value:{states:r.keys.map(key=>receipts.status({id:r.id,key})??null)}})
      if(r.operation==='receipt')return send({n,value:{delivery:receipts.status(r)}})
      const checking=r.operation==='queueCheck'
      if(checking){
        const prior=receipts.status(r)
        if(prior==='cancelled')return send({n,value:{state:'cancelled'}})
        if(!['queued','unknown'].includes(prior)||writers.has(r.id))return send({n,value:{state:'unknown'}})
        r.queueId=receipts.queueId(r)
      }
      const write=r.operation==='execute',watch=r.operation==='watch'
      const refuse=()=>send({n,value:{delivery:'rejected',reason:'writer_busy',receipt:'设备忙，未发送，请手动重试。'}})
      if(active>=(write?8:watch?3:6))return write?refuse():send({n,error:'busy'})
      if(write){
        if(writers.has(r.id))return send({n,error:'uncertain'})
        const prior=receipts.reserve(r)
        if(prior)return send({n,error:'uncertain'})
        writers.add(r.id)
      }
      active++;workers++
      const began=Date.now()
      const child=spawn(process.execPath,[join(import.meta.dirname,'worker.mjs')],{stdio:['pipe','pipe','ignore']})
      jobs.set(n,()=>{if(!write)child.kill()})
      let answered=false
      const timeout=setTimeout(()=>child.kill(),write?45000:watch?650000:8500)
      child.on('error',()=>{})
      child.stdin.on('error',()=>{})
      child.once('close',code=>{
        workerMs+=Math.max(0,Date.now()-began)
        active--;jobs.delete(n);clearTimeout(timeout)
        if(write)writers.delete(r.id)
        if(!answered)send(watch&&code===0?{n,done:true}:{n,error:'worker-exit'})
      })
      createInterface({input:child.stdout}).on('line',line=>{
        if(answered)return
        if(line.length>900000)return child.kill()
        try{
          const value=JSON.parse(line)
          if(value.resources){
            const {cpu,peak}=value.resources
            if(Number.isSafeInteger(cpu)&&Number.isSafeInteger(peak)){
              workerCpuMs+=cpu;peakKiB=Math.max(peakKiB,peak)
            }
            delete value.resources
          }
          if(watch)return send({n,event:value})
          if(checking){
            if(value.state==='cancelled')receipts.finish(r,'cancelled')
            if(value.state==='waiting')receipts.finish(r,'queued',value.queueId)
          }
          if(write)receipts.finish(r,value.error||value.delivery==='rejected'?'rejected':value.delivery==='queued'?'queued':value.delivery==='unknown'?'unknown':value.receipt||value.accepted?'sent':'unknown',value.queueId)
          delete value.queueId
          answered=true
          send({n,value})
        }catch{child.kill()}
      })
      child.stdin.end(JSON.stringify({...r,measure:true,localQueue:r.id?.startsWith('codex:')&&capabilities().queue===true}))
    }
  })
  server.listen(path,()=>{
    writeFileSync(join(dir,'next'),path)
    renameSync(join(dir,'next'),join(dir,'current'))
  })
  process.once('SIGTERM',()=>{server.close();process.exit()})
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  const dir=import.meta.dirname.split('/').at(-2)==='releases'?join(import.meta.dirname,'../..'):import.meta.dirname
  if(process.argv[2]==='--verify-queue'){
    // Verify a staged pair while the previous agent still owns the socket.
    const capabilities=codexCapabilities(dir)
    let state=capabilities()
    while(state.checking){
      await new Promise(resolve=>setTimeout(resolve,500))
      state=capabilities()
    }
    const proof=codexCapabilities(dir)()
    if(!state.queue||!proof.cached)throw Error('Queue verification failed')
    console.log(JSON.stringify({cli:state.cli,desktop:state.desktop,reused:!!state.cached}))
  }else if(process.argv[2]==='bridge'){
    const socket=connect(readFileSync(join(dir,'current'),'utf8'))
    socket.on('error',()=>process.exit(1))
    process.stdout.on('error',()=>process.exit(1))
    socket.on('close',()=>process.exit())
    process.stdin.pipe(socket).pipe(process.stdout)
  }else serve(dir)
}
