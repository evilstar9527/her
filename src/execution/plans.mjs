import {consumeObservations} from '../shared/receipts.mjs'
import {join} from 'node:path'
import {STATE_DIR} from '../infrastructure/config.mjs'
import {memoryVersion,readSnapshot,taskQueue,taskInputs} from '../infrastructure/storage/state.mjs'
import {horizon,planRows} from '../tasks/horizon.mjs'
import {sameEpoch,waiting,planOutcome,workReceipt} from '../tasks/lifecycle.mjs'
import {contextEngine} from '../core/context.mjs'
import {digest,objectives} from '../tasks/goals.mjs'
import {isQuery} from '../tasks/operations.mjs'
import {availableTools} from '../tasks/contract.mjs'
import {agentRuntime} from '../tasks/runtime.mjs'
import {taskHub} from '../tasks/hub.mjs'
import {resultStore} from '../tasks/results.mjs'
import {workRecord} from '../tasks/history.mjs'
import {phase,delegated} from '../tasks/overview.mjs'
import {request} from '../infrastructure/wire.mjs'
import {taskLedger} from '../tasks/ledger.mjs'

const file=join(STATE_DIR,'private/plans.json')
const ledgerFile=join(STATE_DIR,'private/runtime.json')
export function recoveryBatch(rows,plans,now){
  const withdrawn=new Set(plans.flatMap(p=>p.withdraw??[]).map(key=>digest(key)))
  const due=rows.filter(r=>r.status==='pending'&&Number.isFinite(r.retryAt)&&r.retryAt<=now&&!withdrawn.has(r.goalId))
  return [...new Set(due.map(r=>r.goalId))].slice(0,16)
}
function evidence(fence,options){
  const {work,mobile,dialog,originals}=taskInputs(fence,options)
  consumeObservations(dialog)
  const entries=dialog.rows
  const sessions=entries.flatMap(e=>e.turns.filter(t=>t.delivery).map(t=>({
    taskId:e.id,runId:t.key,delivery:t.delivery,phase:t.phase,at:t.observedAt??t.at
  })))
  return {work,mobile,originals,sessions}
}
export function planService(workers,{clients,context,agent:fixture,createPhone}={}){
  const epoch=()=>memoryVersion().fence
  const ledger=fixture?null:taskLedger(ledgerFile)
  const agent=fixture??agentRuntime({file:ledgerFile,ledger,epoch,reviewsFile:join(STATE_DIR,'private/runtime-reviews.json')})
  const memory={agent,memoryEpoch:epoch,toolResults:resultStore({epoch,file:join(STATE_DIR,'private/tool-results.json')})}
  const phone=createPhone?.({agent,epoch})
  const hub=taskHub({memory,core:phone?.core??{},mobile:phone?.mobile,clients,checkResults:workers.review})
  const execute=hub.execute
  let wake,inboxUntil=0
  execute.channel=r=>!(phone&&r.tool==='mobile')&&!isQuery(r.tool,r.operation)&&!(r.tool==='folo'&&r.operation==='entries.markRead')
  execute.available=()=>wake?.()
  execute.contextRevision=()=>memoryVersion().context
  execute.context=context??(async input=>{
    const {work,mobile}=evidence(epoch())
    const tasks=[...work.map(workRecord),...mobile,...delegated(agent.snapshot()),...plans.rows()]
      .map(x=>({...x,group:phase(x)})).filter(x=>['running','attention'].includes(x.group))
      .map(({id,tool,group,state,goal,title,workSpace,project,app})=>({id,tool,group,state,goal,title,workSpace,project,app}))
    if(input.workSpace?.length&&!(input.workSpace.length===1&&input.workSpace[0]==='personal')){
      return contextEngine({clock:Date.now,objectives:(spaces,exclude)=>objectives({tasks},spaces,exclude)})(input)
    }
    try{return await request('memory','planContext',[input,tasks],{ms:5000})}
    catch(e){
      if(['memory unavailable','service timeout','stale','offline'].includes(e.message))throw Error('context unavailable')
      throw e
    }
  })
  execute.tools=scopes=>availableTools(name=>!['plan','confirm'].includes(name)&&(name!=='inbox'||Date.now()<inboxUntil),scopes)
  execute.evidence=row=>{
    if(row.tool!=='work'&&row.executor!=='mobile')return {}
    const {work,mobile}=evidence(epoch(),row)
    const job=work.find(x=>x.id===row.runId&&workReceipt(x).taskId===row.taskId)
    return {run:job&&{status:job.state,result:job.result},receipt:mobile.find(x=>x.runId===row.runId)?.summary}
  }
  const plans=horizon({file,agent,epoch,execute,workers,durable:true})
  const read=()=>readSnapshot(STATE_DIR,['private/plans.json'])['private/plans.json']?.rows??[]
  let audit={},waitingForEntry=0,waitingForReceipt=0
  let busy=false,closed=false,pending=0,nextAudit=0,lastRecovery=0,receiptFailures=0
  function receipt(id,version){
    const p=read().find(x=>x.id===id&&x.version===version&&sameEpoch(x,epoch()))
    if(!p)return false
    for(const key of p.withdraw??[]){
      const row=agent.snapshot().findLast(x=>x.goalId===digest(key))
      if(row&&waiting.has(row.status)&&!agent.cancelRead(key))return false
    }
    if(p.notify)agent.settle('plan',id,planOutcome(p),id,p.notify.assisted?Date.now()+30*86400000:undefined,p.notify.assisted)
    return agent.checkpointReady()
  }
  async function maintain(){
    const rows=read().filter(p=>sameEpoch(p,epoch()))
    waitingForEntry=rows.filter(p=>p.state==='running'&&p.child?.channel&&!p.child.claimed).length
    waitingForReceipt=rows.filter(p=>p.state==='running'&&p.child?.claimed&&!p.child.received).length
    pending=rows.filter(p=>p.notify||p.withdraw?.length).length
    await plans.flush(receipt,{limit:4,onError:()=>receiptFailures++})
    const now=Date.now()
    if(now-lastRecovery<4500)return
    if(now>=nextAudit){
      nextAudit=now+30000
      const {work,mobile,sessions,originals}=evidence(epoch(),{audit:true})
      agent.reconcileWork(work)
      agent.reconcileReceipts({sessions,mobile,plans:planRows({rows},epoch())})
      await agent.auditReads(id=>originals.get(id),workers.review)
      if(ledger){
        if(!agent.checkpointReady())throw Error('checkpoint unavailable')
        audit=ledger.audit(agent.snapshot())??audit
      }
    }
    const candidates=recoveryBatch(agent.snapshot().filter(x=>!x.readCheckpoint?.volatile||x.owner==='execution'),rows,now)
    await agent.recover(execute,{candidates:new Set(candidates)})
    lastRecovery=now
  }
  function tick(){
    if(closed||process.env.HER_REHEARSAL==='1')return
    try{
      ledger?.drain()
      if(!busy){
        busy=true
        void maintain().catch(()=>receiptFailures++).finally(()=>{busy=false})
      }
      void plans.tick().catch(()=>console.error('plan dispatch check failed'))
    }catch{receiptFailures++;console.error('plan scheduler check failed')}
  }
  const timer=setInterval(tick,5000)
  function mutate(fn,expected,args){
    if((expected??0)!==(epoch()??0))throw Error('stale')
    const result=fn(...args)
    setImmediate(tick)
    return result
  }
  async function claim([fence,inbox],{signal}){
    if(wake||closed||signal.aborted)throw Error('offline')
    if((epoch()??0)!==(fence??0))throw Error('stale')
    inboxUntil=inbox===true?Date.now()+25000:0
    const job=plans.claim()
    if(job)return job
    await new Promise(resolve=>{
      const done=()=>{clearTimeout(timeout);wake=null;signal.removeEventListener('abort',done);resolve()}
      const timeout=setTimeout(done,20000)
      wake=done
      signal.addEventListener('abort',done,{once:true})
    })
    if(!closed&&!signal.aborted&&(epoch()??0)===(fence??0))return plans.claim()
  }
  return {phone,epoch,methods:{claim,
    received:([fence,...args])=>mutate(plans.received,fence,args),
    command:([expected,...args])=>mutate(plans.command,expected,args),
    change:([expected,...args])=>mutate(plans.change,expected,args)
  },health:()=>({pending,lastRecovery,receiptFailures,...taskQueue(),...audit,waitingForEntry,waitingForReceipt}),
  busy:()=>busy||!!plans.inflight(),close(){closed=true;wake?.();clearInterval(timer);plans.close();ledger?.drain()}}
}
