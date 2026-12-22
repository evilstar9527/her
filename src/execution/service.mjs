import {routed} from '../infrastructure/ingress.mjs'
import {phoneExecutor} from './phone.mjs'
import {mobileResume} from './resume.mjs'
export {mobileResume}
import {planService} from './plans.mjs'
import {query} from '../tools/reading/folo.mjs'
import {lark} from '../tools/feishu/feishu.mjs'
import {isolatedWorkers} from '../tasks/supervisor.mjs'

export function executor(){
  const pool=isolatedWorkers({idleMs:90000})
  const plans=planService(pool,{createPhone:routed?phoneExecutor:undefined})
  const {phone}=plans
  const unavailable=()=>{throw Error('offline')}
  const methods={...plans.methods,phoneWatch:phone?.watch??unavailable,phoneAction:phone?.action??unavailable,
    status:()=>({protocol:1,pid:process.pid,phone:phone?.status(),planning:plans.busy(),...plans.health(),pages:phone?.core.plans.size??0,workers:pool.stats()}),
    folo:([args],{signal})=>query(args,signal),
    lark:([args,timeout],{signal})=>lark(args,{timeout,signal}),
    decide:([data,tools],{signal})=>pool.decide(data,tools,signal),
    authorize:([data],{signal})=>pool.authorize(data,signal),
    review:([data],{signal})=>pool.review(data,signal),
    interpret:([data,text])=>pool.interpret(data,text),
    classify:([data])=>pool.classify(data)
  }
  return {methods,close(){phone?.close();plans.close();pool.close()}}
}
