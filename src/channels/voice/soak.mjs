import {budget} from '../../tools/mobile/lifetime.mjs'
import {diagnosticCall} from './soak-call.mjs'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {readJSON} from '../../infrastructure/util.mjs'

// Opt-in on this Mac only. No caller-supplied commands, paths or app names.
// Keep test receipts separate from the owner's conversations and task state.
export function observeStandby(dir,idle,clock=Date.now,relay){
  const start=readJSON(path.join(dir,'soak-run.json'),null)?.start
  if(!Number.isSafeInteger(start) || start>clock() || clock()-start>=21600000)return
  const file=path.join(dir,'soak-'+start+'.jsonl')
  const samples=fs.existsSync(file)?fs.readFileSync(file,'utf8').trim().split('\n').flatMap(s=>{
    try{return [JSON.parse(s)]}catch{return []}
  }):[]
  let next=samples.filter(x=>x.kind==='probe').at(-1)?.at+1800000 || start+900000
  const issued=new Set(samples.filter(x=>x.kind==='probe' && x.id).map(x=>x.id))
  let checked=samples.some(x=>x.kind==='simRecall' && x.ok && x.locked)
  let injected=samples.some(x=>x.kind==='disconnect'),socket,pending,timer,drop
  function log(kind,extra={}){
    try{fs.appendFileSync(file,JSON.stringify({at:clock(),kind,...extra})+'\n',{mode:0o600})}catch{}
  }
  const remaining=()=>start+21600000-clock()
  function poll(){
    if(remaining()<=0){stop();return}
    if(pending && clock()-pending.at>=150000){log('timeout');pending.call?.close();pending=null}
    if(!socket || socket.readyState!==1 || pending || clock()<next || remaining()<100000 || !idle())return
    let call
    if(relay && !checked){
      try{call=diagnosticCall(relay)}catch{log('simError')}
    }
    const id=call?.id??randomUUID(),link=socket
    try{link.send('screen:'+JSON.stringify({id,selfCheck:true}))}catch{call?.close();return}
    pending={id,at:clock(),call}
    next=clock()+1800000
    issued.add(id)
    log('probe',{id})
    if(call){
      call.hangup()
      log('simHangup')
    }
    if(!injected){
      drop=setTimeout(()=>{
        if(pending?.id===id && link===socket && idle() && remaining()>0){
          injected=true
          log('disconnect')
          link.terminate()
        }
      },5000)
      drop.unref()
    }
  }
  function bind(link){
    if(remaining()<=0)return
    socket=link
    log('online')
    link.on('ping',()=>{if(link===socket && remaining()>0)log('heartbeat')})
    link.once('close',()=>{if(link===socket){socket=null;log('offline')}})
  }
  function consume(id,message){
    if(!pending || pending.id!==id)return issued.has(id)
    const m=/^手机自检完成，当时(已|未)锁屏，电量(\d{1,3})%。$/.exec(message)
    log(m?'result':'unverified', {ms:clock()-pending.at,...(m?{locked:m[1]==='已',level:Number(m[2])}:{})})
    const {call}=pending
    pending=null
    if(call){
      const locked=m?.[1]==='已'
      call.verify(message).then(ok=>{
        log('simRecall',{ok,locked})
        checked=ok && locked
      }).catch(()=>log('simError')).finally(call.close)
    }
    return true
  }
  function stop(){pending?.call?.close();clearInterval(timer);clearTimeout(drop);socket=null}
  timer=setInterval(poll,15000)
  timer.unref()
  return {poll,bind,consume,stop}
}

// One fixed handset probe. The simulated call closes immediately after dispatch.
// No microphone, caller-provided text, message replay or conversation persistence.
export function hangupCheck(dir,core,relay,record,now=Date.now){
  const file=path.join(dir,'hangup-check.json')
  if(!core.online||core.inflight()||core.plans.size||!fs.existsSync(file))return
  const at=readJSON(file,{})?.at
  if(!Number.isSafeInteger(at)||at>now()||now()-at>30000)return
  let call,timer
  try{
    fs.renameSync(file,file+'.used')
    call=diagnosticCall(relay)
    const start=now(),id=call.id
    const onResult=message=>{
      clearTimeout(timer)
      const valid=/^手机自检完成，当时(已|未)锁屏，电量\d{1,3}%。$/.test(message)
      call.verify(message).then(ok=>record(valid&&ok?'hangupVerified':'hangupUnverified',now()-start))
        .catch(()=>record('hangupError')).finally(call.close)
    }
    if(!core.track(id,{app:'手机自检',selfCheck:true,diagnostic:true,onResult})||
       !core.send('screen:'+JSON.stringify({id,selfCheck:true}))){
      core.untrack(id,'not-dispatched')
      core.save()
      throw Error('offline')
    }
    call.hangup()
    record('hangupProbe')
    timer=setTimeout(()=>{
      core.untrack(id,'interrupted')
      core.save()
      call.close()
      record('hangupTimeout')
    },budget.selfCheck)
    timer.unref()
  }catch{call?.close();record('hangupError')}
}
