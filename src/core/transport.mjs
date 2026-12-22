import {routed,routePath} from '../infrastructure/ingress.mjs'
import {cloudEdge} from './cloud-edge.mjs'
import {connectDoubao} from '../channels/voice/doubao.mjs'
import {stateText} from '../infrastructure/storage/state.mjs'
import {relay} from '../channels/voice/call.mjs'
import {executionRuntime} from './execution.mjs'
import {transcribe} from '../tools/audio/transcribe.mjs'
import {runDialogueCheck,runHandoffCheck} from '../channels/voice/dialogue-check.mjs'
import {observeStandby,hangupCheck} from '../channels/voice/soak.mjs'
import {transferCheck,inspectTransfer,claimReadCheck} from '../tools/mobile/parallel-check.mjs'
import {upstream} from '../channels/voice/upstream.mjs'
import http from 'node:http'
import {serveHistory} from '../channels/app/history.mjs'
import {serveInput} from '../channels/app/input.mjs'
import {callLink} from '../channels/voice/link.mjs'
import {speechFrames} from '../tasks/jobs.mjs'
import fs from 'node:fs'
import path from 'node:path'
import {createRequire} from 'node:module'
import {STATE_DIR} from '../infrastructure/config.mjs'
import {realtimeRoute} from '../infrastructure/models/gateway.mjs'
import {log,localDate,writeFileAtomic} from '../infrastructure/util.mjs'

const dir = path.join(STATE_DIR, 'voice')
export const callLimit = used => Number.isSafeInteger(used) && used>=0 ? Math.max(0,Math.min(900,3600-used)) : 0

export function serve({host, peer, port}, memory, ws = createRequire(path.join(dir,'package.json'))('ws'), connect = () => realtimeRoute(ws,memory,connectDoubao)) {
  if (![host,peer].every(ip => /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+$/.test(ip) || ip === '127.0.0.1')) throw Error('private IP required')
  const edge=!routed&&process.env.HER_EDGE_DIR?cloudEdge(dir,process.env.HER_EDGE_DIR):null
  const paired=req=>routed?req.headers['x-companion-client']==='android'&&!req.headers.origin:edge?edge.allowed(req):req.socket.remoteAddress===peer
  const allowed=req=>paired(req)&&req.method==='GET'
  let typing,busy,call
  const owned=!memory.execution
  const execution=memory.execution??executionRuntime(memory,dir)
  let {screen,metrics,core,mobile,textHub,degraded}=execution
  memory=execution.memory
  function monitor(){
    if(routed)return
    core?.monitor?.(observeStandby(dir,()=>!busy && !typing && !core.inflight(),Date.now,relay))
  }
  monitor()
  const check=()=>{if(!busy && !typing)transferCheck(dir,core,Date.now(),mobile)}
  let watcher
  if(fs.existsSync(dir)){
    watcher=fs.watch(dir,{persistent:false},(_,name)=>{
      if(routed)return
      if(degraded)return
      if(name==='handoff-check.json')
        void runHandoffCheck(dir,mobile,()=>!busy && !typing && core.online && !core.hasLivePlan,memory.voiceMind,metrics.record)
          .catch(()=>metrics.record('handoffCheckFailed'))
      if(name==='dialogue-check.json' && !busy && !typing && core.online)
        void runDialogueCheck(dir,core,relay,()=>!busy && !typing && core.online && !core.inflight(),mobile,memory.voiceMind).catch(()=>metrics.record('dialogueCheckFailed'))
      if(name==='transfer-check.json')check()
      if(name==='hangup-check.json' && !busy && !typing)hangupCheck(dir,core,relay,metrics.record)
      if(name==='read-check.json' && !busy && !typing && core.online){
        const plan=claimReadCheck(dir)
        if(plan && !core.inflight() && !core.plans.size){
          if(plan.lookup)mobile.wechat({lookup:plan.lookup,main:plan.main},{diagnostic:!plan.trial,trial:plan.trial})
          else if(plan.arm){
            // Recheck after the asynchronous phone probe. Never enqueue a
            // field experiment for later unlock or interrupt another task.
            void core.refreshPages(true).then(()=>{
              const page=core.pageState()
              if(page?.locked===false && !page.pages.some(p=>p.app===plan.app && p.display==='主屏') &&
                 core.online && !busy && !typing && !core.inflight() && !core.plans.size)mobile.start(plan)
            }).catch(()=>metrics.record('trialUnavailable'))
          }else mobile.start(plan)
        }
      }
    })
    watcher.on('error',()=>watcher.close())
  }
  const server=edge?.server??http.createServer()
  server.on('request',(req,res)=>{
    if((edge||routed)&&(!paired(req)||['/transfer-test','/Companion.apk'].includes(req.url)))return res.writeHead(403).end()
    if(degraded&&/^\/(tasks|transfer-test|step)(?:[/?]|$)/.test(req.url))return res.writeHead(503).end()
    if ((allowed(req) && (req.url.startsWith('/history?')||req.url==='/tasks'||req.url.startsWith('/tasks?id='))) || (paired(req) && ['GET','POST'].includes(req.method) && (req.url==='/life'||req.url==='/tasks/speech'||req.url==='/tasks/new'||req.url.startsWith('/tasks?id='))))return serveHistory(req,res,{...memory,transcribe,taskOverview:textHub?.overview,taskDetail:memory.taskDialog?.detail,taskSend:memory.taskDialog?.send},dir)
    if(req.url==='/wireless'){
      const port=Number(req.headers['x-companion-port'])
      if(!paired(req) || req.method!=='POST' || req.headers.origin ||
          req.headers['x-companion-client']!=='android' || !Number.isInteger(port) ||
          (port!==0 && (port<1024 || port>65535)))return res.writeHead(403).end()
      try{
        writeFileAtomic(path.join(dir,'android-port.json'),JSON.stringify({port,at:Date.now()}),0o600)
        return res.writeHead(204).end()
      }catch{return res.writeHead(503).end()}
    }
    if (paired(req) && req.method==='POST' && req.url==='/transfer-test')return inspectTransfer(req,res,dir,core)
    if (!routed && paired(req) && req.method==='POST' && req.url==='/step')return screen.handle(req,res)
    if (paired(req) && req.method==='POST' && req.url==='/input') {
      if (typing) return res.writeHead(429).end()
      typing=serveInput(req,res,memory).finally(()=>{typing=null})
      return
    }
    const file = path.join(dir,'Companion.apk')
    if (!allowed(req) || req.url !== '/Companion.apk' || !fs.existsSync(file)) return res.writeHead(404).end()
    res.writeHead(200, { 'Content-Type':'application/vnd.android.package-archive', 'Cache-Control':'no-store',
      'Content-Length':fs.statSync(file).size, 'Content-Disposition':'attachment; filename="Companion.apk"' })
    fs.createReadStream(file).on('error',()=>res.destroy()).pipe(res)
  })
  const gateway = new ws.WebSocketServer({noServer:true, maxPayload:6400})
  const usage = path.join(dir,'usage.json')
  server.on('upgrade',(req,socket,head)=>{
    if (!allowed(req) || routed&&req.url!=='/call' || !['/call','/actions'].includes(req.url) || req.headers.origin || req.headers['x-companion-client'] !== 'android') return socket.destroy()
    gateway.handleUpgrade(req,socket,head, phone=>{
      const raw=phone
      raw.on('error',()=>raw.terminate())
      if(req.url==='/actions'){
        if(degraded)return raw.close(1013,'retry')
        core.bind(raw)
        check()
        log('Companion 手机任务连接已就绪')
        return
      }
      const keyId=req.headers['x-companion-call']
      const id=typeof keyId==='string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(keyId) ? keyId : null
      if (busy) {
        if(!call?.resume?.(id,raw))raw.close(1008,'busy')
        return
      }
      if(req.headers['x-companion-resume']==='1')return raw.close(1008,'expired')
      if(id)phone=callLink(id,raw,60000)
      const start = Date.now(), day = localDate(new Date(start))
      let used = 0
      try {
        used=JSON.parse(stateText(usage)??'{}')[day]??0
        if(!Number.isSafeInteger(used)||used<0)throw Error('invalid usage')
      } catch { return phone.close(1011,'usage') }
      const limit = callLimit(used)
      if (limit <= 0) return phone.close(1008,'limit')
      call = phone
      let done, idle
      busy = new Promise(resolve=>{ done = resolve })
      const elapsed = () => Math.ceil((Date.now()-start)/1000)
      const record = () => {
        try { writeFileAtomic(usage, JSON.stringify({[day]:used+elapsed()})) }
        catch { phone.terminate() }
      }
      const tick = setInterval(()=>{
        if (elapsed() >= limit || idle?.() || (!idle && elapsed()>12)) phone.close(1000,'timeout')
        if (elapsed()%10 === 0) record()
      },1000)
      memory.metric('callStart')
      memory.route?.('call')
      phone.once('close',()=>{
        memory.metric('callEnd')
        memory.route?.(null)
        clearInterval(tick)
        record()
        call = busy = null
        done()
      })
      connect().then(cloud=>{
        if (phone.readyState !== 1) { cloud.on('error',()=>{}); cloud.terminate(); return }
        idle = relay(phone,upstream(cloud,connect),memory,speechFrames,undefined,screen,core)
      }).catch(()=>{metrics.record('error');phone.close(1011,'model')})
    })
  })
  const stopListening=listenWithRetry(server,routed?routePath('conversation'):port,edge?'0.0.0.0':host,metrics.record)
  return {server,
    get degraded(){return !!degraded},
    upgrade(next){
      if(!degraded||busy||typing||!next?.core)return false
      ;({screen,metrics,core,mobile,textHub,memory}=next)
      degraded=false
      monitor()
      return true
    },
    inflight(){
      const tasks=[busy,typing,owned&&execution.inflight()].filter(Boolean)
      return tasks.length?Promise.allSettled(tasks):null
    },
    close(){
      watcher?.close()
      stopListening()
      call?.terminate()
      core?.monitor?.(null)
      if(owned)execution.close()
    }
  }
}

// A bound port, not a constructed server, is the readiness signal.
export function listenWithRetry(server,port,host,record,delay=1000){
  let timer,closed=false,attempt=0
  function listen(){
    timer=null
    if(!closed&&!server.listening)try{if(typeof port==='string'&&port.startsWith('/'))server.listen(port);else server.listen(port,host)}catch(e){retry(e)}
  }
  function retry(e){
    if(closed||server.listening||timer)return
    log('Companion 监听失败 '+(e?.code??'closed'))
    record('listenerFailed')
    timer=setTimeout(listen,Math.min(30000,delay*2**Math.min(5,attempt++)))
    timer.unref()
  }
  server.on('error',retry)
  server.on('close',retry)
  server.on('listening',()=>{
    if(closed)return server.close()
    if(attempt)record('listenerRecovered')
    attempt=0
  })
  listen()
  return ()=>{closed=true;clearTimeout(timer);server.close()}
}
