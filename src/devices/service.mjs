import {phoneHub} from './phone.mjs'
import {routed} from '../infrastructure/ingress.mjs'
import {githubQuery} from '../tools/work/github.mjs'
import {astraMessage,bindDesktopInference} from '../infrastructure/models/gateway.mjs'
import {deviceService,deviceStats} from './directory.mjs'
import {memoryFence} from '../shared/memory-fence.mjs'
import {gatewaySSH} from '../core/nodes/gateway-ssh.mjs'
import {isolatedWorkers} from '../tasks/supervisor.mjs'

// Collapse concurrent snapshots only. An intervening command invalidates
// all pre-command reads for that device. No response cache or write retries.
export function sessionReader(call){
  const pending=new Map()
  return (device,req)=>{
    if(req.operation==='execute'){
      for(const [key,job] of pending)if(job.device===device)pending.delete(key)
    }
    if(req.operation!=='observe'&&req.operation!=='discover')return call(device,req)
    const key=JSON.stringify([device,req])
    if(pending.has(key))return pending.get(key).promise
    if(pending.size>=32)throw Error('busy')
    const job={device}
    job.promise=Promise.resolve().then(()=>call(device,req)).finally(()=>{
      if(pending.get(key)===job)pending.delete(key)
    })
    pending.set(key,job)
    return job.promise
  }
}
export function deviceHub(){
  const pool=isolatedWorkers({idleMs:90000})
  const stats=deviceStats()
  const gateway=gatewaySSH(process.env.HER_EDGE_DIR,undefined,stats.record,pool.session)
  if(!gateway)throw Error('missing registry')
  const session=sessionReader((device,req)=>gateway.call(device,req))
  bindDesktopInference(gateway.infer)
  const phone=routed?phoneHub(stats):null
  const devices=deviceService(gateway,session,memoryFence(),stats,phone)
  const jobs=new Map()
  async function run([m],{event,signal,control}){
    if(!/^[a-f0-9-]{36}$/i.test(m.id)||!gateway.routes.some(r=>r.device===m.device&&r.area===m.area&&r.engine===m.engine))throw Error('denied')
    let stopped=false,handle
    control(x=>{if(x==='stop'){stopped=true;handle?.stop()}})
    const machine=await gateway.prepare(m.device,m.engine)
    signal.throwIfAborted()
    if(stopped&&!m.attach)return {type:'done',code:1,stopped:true}
    if(jobs.has(m.id)&&!m.attach)throw Error('already submitted')
    // Reattach only to an existing remote run. Never give an attach a prompt.
    if(m.attach){delete m.prompt;delete m.system;delete m.profile}
    return new Promise((resolve,reject)=>{
      const finish=value=>{
        if(jobs.get(m.id)===handle)jobs.delete(m.id)
        resolve(value)
      }
      handle=gateway.start(machine,m,msg=>msg.type==='done'?finish(msg):event(msg))
      jobs.set(m.id,handle)
      if(stopped)handle.stop()
      signal.addEventListener('abort',()=>{
        handle.detach()
        finish({type:'done',code:1})
      },{once:true})
    })
  }
  const methods={...devices.methods,phoneLink:phone?.subscribe??(()=>{throw Error('offline')}),
    status:()=>({protocol:1,pid:process.pid,android:phone?.report(),jobs:jobs.size,workers:pool.stats()}),
    prepare:async([device,engine])=>{
      await gateway.prepare(device,engine)
      return gateway.health.get(device)
    },
    session:async([device,req],{signal,event})=>{
      if(req.operation==='watch')Object.assign(req,{signal,notify:event})
      return session(device,req)
    },
    run,
    claudeInput:([id,input])=>jobs.get(id)?.input?.(input)??{error:'stale'},
    github:(args,io)=>githubQuery(gateway,args,io),
    astra:([opts],{signal})=>astraMessage({...opts,signal}),
  }
  return {methods,close(){
    phone?.close()
    devices.close()
    for(const h of jobs.values())h.detach()
    pool.close()
  }}
}
