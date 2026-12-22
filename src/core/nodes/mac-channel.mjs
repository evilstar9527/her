import {createHash} from 'node:crypto'
import {spawn} from 'node:child_process'
import {sshArgs,sshPath} from '../../tools/work/remote.mjs'
import {containsSecret,MASK,redact} from '../../infrastructure/util.mjs'
import {decodeSession} from './ssh-sessions.mjs'

// Only open over a host-key-verified registered SSH route. No TCP listener,
// dynamic command, prompt in argv, or recovery replay of a submitted command.
export function macChannel(open=m=>spawn('/usr/bin/ssh',[...sshArgs(m),
  sshPath+'exec node "$HOME/.her/mac-link/agent139/agent.mjs" bridge'],{stdio:['pipe','pipe','ignore']}),probeMs=1800,portHint=()=>undefined){
  let child,serial=0,ready=false,last=0,after=0,closed=false,reconnects=0,requests=0
  const pending=new Map()
  let power,powerAt
  function notePower(value){
    if(['locked','unlocked','awake','sleep'].includes(value)){power=value;powerAt=Date.now()}
  }
  let maintenance,codex,usage,probe,activeUntil=0,protocol=0,failedAt=0,recoveredMs,recoveredAt,failures=0,checkedAt=0
  function check(){
    if(!ready)return Promise.resolve(false)
    if(probe)return probe.promise
    const seq=++serial
    let resolve
    const promise=new Promise(done=>{resolve=done})
    const timeout=setTimeout(()=>{
      if(probe?.seq!==seq)return
      failures++
      reset()
    },probeMs)
    probe={seq,promise,finish(ok){
      clearTimeout(timeout);probe=undefined
      if(ok)checkedAt=Date.now()
      resolve(ok)
    }}
    child.stdin.write(JSON.stringify({ping:seq,wireless:protocol>=146?portHint():undefined})+'\n')
    return promise
  }
  function reset(){
    if(ready&&!closed)failedAt=Date.now()
    ready=false
    probe?.finish(false)
    child?.kill()
    child=undefined
    after=Date.now()+800
    for(const task of pending.values())task.fail('transport')
  }
  function start(machine){
    if(closed||child||Date.now()<after)return
    const {roots,desktop,namespace,includeHome,nativeIndex,controlSocket}=machine
    const identity=machine.legacySessionIds?[machine.device,true]:[]
    const expected=createHash('sha256').update(JSON.stringify([roots,desktop,namespace,includeHome,nativeIndex,controlSocket,...identity])).digest('hex')
    const proc=child=open(machine)
    const stop=()=>{if(child===proc)reset()}
    for(const stream of [proc,proc.stdin,proc.stdout])stream.on('error',stop)
    proc.once('close',stop)
    let buf=''
    last=Date.now()
    proc.stdout.setEncoding('utf8')
    proc.stdout.on('data',data=>{
      if(proc!==child)return
      buf+=data
      let end
      while((end=buf.indexOf('\n'))>=0){
        if(end>1000000)return stop()
        try{
          const row=JSON.parse(buf.slice(0,end))
          buf=buf.slice(end+1)
          last=Date.now()
          if(!ready){
            if(row.hello!==139||row.profile!==expected)return stop()
            protocol=row.protocol??139
            power=powerAt=undefined
            notePower(row.power)
            codex=row.codex
            if(failedAt){recoveredAt=last;recoveredMs=last-failedAt;failedAt=0}
            reconnects++;ready=true;checkedAt=last
          }else if(row.power)notePower(row.power)
          else if(row.pong){
            if(power==='sleep'&&last-powerAt>10000)notePower('awake')
            if(probe&&(row.pong===probe.seq||protocol===139&&row.pong===true)){
              if(row.codex)codex=row.codex
              const m=row.maintenance
              maintenance=m&&['offline','healthy','checking'].includes(m.state)&&Number.isSafeInteger(m.checkedAt)?
                {state:m.state,checkedAt:m.checkedAt}:undefined
              if(row.usage)usage=Object.fromEntries(['uptime','cpuMs','workers','workerMs','workerCpuMs','peakKiB','probes']
                .filter(k=>Number.isSafeInteger(row.usage[k])&&row.usage[k]>=0).map(k=>[k,row.usage[k]]))
              probe.finish(true)
            }
          }else pending.get(row.n)?.receive(row)
        }catch{return stop()}
      }
      if(buf.length>1000000)stop()
    })
  }
  const timer=setInterval(()=>{
    if(!child)return
    const idle=Date.now()-last
    if(!ready){if(idle>9000)reset();return}
    if(idle>=(Date.now()<activeUntil||pending.size?4500:30000))void check()
  },1000).unref()
  async function call(r){
    const writing=r.operation==='execute'
    const offline=()=>{throw Error(writing?'not-dispatched':'transport')}
    if(!ready||pending.size>=12||child.stdin.writableLength>500000)offline()
    const connection=child
    if(r.operation!=='discover')activeUntil=Date.now()+15000
    if((writing||Date.now()-last>3500||probe)&&!await check())offline()
    if(!ready||child!==connection||pending.size>=12)offline()
    const n=++serial,watch=r.operation==='watch',write=r.operation==='execute'
    if(write&&(typeof r.text!=='string'||containsSecret(r.text)||r.text.includes(MASK)||Date.now()>=r.deadline))throw Error('stale')
    const {signal,notify,...body}=r
    if(signal?.aborted)throw Error('stale')
    return new Promise((resolve,reject)=>{
      const cancel=()=>{if(!write&&child)child.stdin.write(JSON.stringify({n,cancel:true})+'\n')}
      const abort=()=>{cancel();finish()}
      const timeout=setTimeout(()=>{
        cancel();fail('worker-timeout')
        if(Date.now()-last>4000)reset()
      },write?47000:watch?15000:['activate','queueCheck'].includes(r.operation)?10000:5000)
      function finish(err,value){
        clearTimeout(timeout);pending.delete(n)
        signal?.removeEventListener('abort',abort)
        if(err)reject(err)
        else resolve(value)
      }
      const fail=error=>finish(Error(error))
      signal?.addEventListener('abort',abort,{once:true})
      pending.set(n,{fail,receive({error,value,event,done}){
        if(error)return fail(error)
        if(watch&&event){
          timeout.refresh()
          if(event.changed)notify({changed:true})
          else if(typeof event.text==='string')notify({after:event.after,text:redact(event.text)})
          return
        }
        if(['activate','queueCheck'].includes(r.operation))return finish(null,value)
        if(r.operation==='receipts')return finish(null,value?.states)
        if(r.operation==='receipt')return finish(null,value?.delivery)
        if(watch&&done)return finish()
        try{finish(null,decodeSession(value,r))}catch(e){finish(e)}
      }})
      requests++
      child.stdin.write(JSON.stringify({n,r:body})+'\n')
    })
  }
  function warm(){
    if(ready&&Date.now()-last>4000)void check()
  }
  return {start,call,warm,get ready(){return ready},status:()=>({ready,last,maintenance,usage,codex,protocol,power,powerAt,checkedAt,failedAt,failures,recoveredMs,recoveredAt,checking:!!probe,reconnects:Math.max(0,reconnects-1),requests}),
    close(){closed=true;clearInterval(timer);reset()}}
}
