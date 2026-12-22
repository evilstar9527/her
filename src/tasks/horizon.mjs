import {reviewedStatus} from './goals.mjs'
import {planOutcome,planProof,sameEpoch} from './lifecycle.mjs'
import {agentLoop,readonly} from './runtime.mjs'
import {migratePlans} from './plan-migration.mjs'
import {parseLocalStamp,localStamp,writeFileAtomic} from '../infrastructure/util.mjs'
import {stateText} from '../infrastructure/storage/state.mjs'
import {supervisor} from './supervisor.mjs'
import {clean,proof,safeRead} from './evidence.mjs'
import {fields,isQuery,reads} from './operations.mjs'
import {digest} from './goals.mjs'
import {firstBatch,stepSchema} from './contract.mjs'
import {waiting} from './store.mjs'

export const maxActiveGoals=3
const minute=60000,day=1440*minute
const terminal=new Set(['completed','cancelled'])
export function planRows(db,epoch){
  return (db?.rows??[]).filter(p=>sameEpoch(p,epoch)).map(p=>({
    id:p.id,runId:p.id,tool:'plan',title:p.goal,workSpace:p.workSpace,state:p.state,
    at:p.updated,endedAt:p.endedAt,status:p.note,nextAt:p.nextAt,created:p.created,...planProof(p)
  }))
}

// A first-turn proposal is disposable. Only the coordinator admits it and
// only after checking the whole set against the current scope and bindings.
function firstReads(p,tools){
  const steps=p.initialReads
  delete p.initialReads
  if(!steps?.length||steps.length>4||p.sequence||p.direction||p.history.length)return []
  const batch=firstBatch(steps,stepSchema(reads),reads)
  if(batch.some(r=>!tools.some(t=>t.function.name===r.tool)||r.workSpace.some(s=>!p.workSpace.includes(s))))return []
  return batch.map(r=>({request:r,reason:r.goal,milestones:p.milestones}))
}

// The parent owns timing and evidence. The normal runtime owns each child,
// its deduplication key, executor receipt and recovery after interruption.
export function horizon({file,agent,execute,workDetail,viewOnly=false,durable=false,epoch=()=>0,now=Date.now,
  workers=supervisor(),decide=workers.decide,authorize=workers.authorize,review=workers.review,record=()=>{}}){
  const db=JSON.parse(stateText(file)??'{"rows":[]}')
  if(!Array.isArray(db.rows)||db.rows.some(p=>!p?.id||!Array.isArray(p.log)||!Array.isArray(p.history)))
    throw Error('invalid plans')
  if(!viewOnly&&migratePlans(db))writeFileAtomic(file,JSON.stringify(db),0o600)
  const jobs=new Map()
  let closed=false,timer
  const current=p=>!closed&&sameEpoch(p,epoch())&&db.rows.includes(p)
  function save(p){
    db.rows=db.rows.filter(x=>sameEpoch(x,epoch()))
    p.updated=now()
    p.version++
    writeFileAtomic(file,JSON.stringify(db),0o600)
  }
  function note(p,text,wait=0,state='running',kind='progress'){
    p.state=state
    p.note=text
    p.nextAt=state==='running'?now()+wait:null
    if(terminal.has(state))p.endedAt=now()
    p.log=[...p.log.slice(-79),{at:now(),text,kind}]
    // The intent and the checkpoint commit together. Only idempotent control
    // receipts enter this outbox, never prompts or side-effecting requests.
    if(durable&&(state!=='running'||kind==='adjust'||kind==='resume'))
      p.notify={version:p.version+1,assisted:state==='running'}
    save(p)
    if(!durable&&state!=='running')agent.settle('plan',p.id,planOutcome(p),p.id)
  }
  const find=id=>db.rows.find(p=>p.id===id&&current(p))
  function change(id,version,action,text){
    const p=find(id)
    if(!p||terminal.has(p.state)||p.version!==version)return '计划已变化，请刷新后查看。'
    const interrupt=()=>{
      delete p.initialReads
      if(p.child?.channel&&!p.child.claimed)delete p.child
      p.direction=(p.direction??0)+1
      jobs.get(p)?.controller.abort()
      // Withdraw only this goal's obsolete read, including a scheduled retry.
      // Keep writes attached until the runtime can reconcile their receipts.
      if(p.child&&isQuery(p.child.request.tool,p.child.request.operation)){
        const key=p.child.key
        if(durable){
          p.withdraw=[...new Set([...(p.withdraw??[]),key])]
          delete p.child
        }else if(agent.cancelRead?.(key)||!agent.snapshot().some(x=>x.goalId===digest(key)))delete p.child
      }
    }
    if(action==='stop'||action==='pause'){
      interrupt()
      note(p,action==='stop'?'已停止后续安排。':'已暂停后续安排。',0,action==='stop'?'cancelled':'paused')
      return p.note+(p.withdraw?.length?'只读子任务取消待确认。':p.child?'已派出的子任务仍可在任务中心单独管理。':'')
    }
    if(action!=='resume'){
      const input=clean(text,1200)
      if(!input||p.amendments.join('\n').length+p.original.length+input.length+1>4800)return '补充内容无法安全保存，未修改。'
      p.amendments.push(input)
      p.milestones=[]
    }
    interrupt()
    p.errors=p.rejections=0
    note(p,action==='resume'?'已恢复，先核对已完成的步骤。':'更新要求 · '+p.amendments.at(-1),0,'running',action==='resume'?'resume':'adjust')
    if(!durable)agent.settle('plan',id,planOutcome(p),id,now()+30*day,true)
    wake()
    return p.note
  }
  function command(r,{key,utterance,observed}){
    const original=clean(utterance,4000)
    if(!key||!original||!r.authorization?.trim()||!original.includes(r.authorization))
      return {status:'blocked',literal:'未核实本次委派，未修改计划。'}
    if(r.operation!=='start'){
      const p=find(r.target)
      if(!p||!observed?.some(x=>x.id===p.id)&&!original.includes(p.id))
        return {status:'blocked',literal:'请先明确要调整哪一个长期目标。'}
      const seen=observed?.find(x=>x.id===p.id)?.direction
      if(seen!=null&&seen!==(p.direction??0))return {status:'blocked',literal:'目标已调整，请重新查看进度。'}
      const before=p.version
      const literal=change(p.id,before,r.operation,original)
      return before===p.version?{status:'blocked',literal}:{changed:true,literal}
    }
    if(r.target||original!==utterance.trim())return {status:'blocked',literal:'无法完整保存委派，未启动。'}
    const id='plan:'+digest(key)
    let p=find(id)
    if(!p){
      p={id,epoch:epoch(),original,goal:r.goal,workSpace:r.workSpace?.length?r.workSpace:['personal'],
        created:now(),version:0,sequence:0,errors:0,amendments:[],
        milestones:(r.milestones??[]).slice(0,10).map(x=>clean(x,180)).filter(Boolean),history:[],log:[]}
      if(r.initialReads?.length)p.initialReads=r.initialReads
      db.rows.push(p)
      try{note(p,'已接收，准备拆分阶段。')}catch(e){db.rows.pop();throw e}
    }
    wake()
    return {taskId:id,runId:id,pending:true,deadline:now()+30*day,literal:'已经放进任务中心，我会分阶段跟进。'}
  }
  function detail(id){
    const p=find(id)
    if(!p)return
    const next=p.nextAt?'下次检查 '+localStamp(p.nextAt):''
    const goal=[p.goal,...p.amendments].join('\n')
    const progress=[p.note,...p.milestones.map(x=>'· '+x),next].filter(Boolean).join('\n')
    const active=p.child&&agent.snapshot().findLast(x=>x.goalId===digest(p.child.key))
    const stages=p.history.slice(-80).map(({at,stage,status,taskId})=>({at,stage,status,taskId}))
    if(p.child)stages.push({stage:p.child.request.goal,at:active?.at,status:'running',taskId:active?.taskId})
    const plan={created:p.created,nextAt:p.nextAt,note:p.note,stages,
      remaining:terminal.has(p.state)?[]:p.milestones,events:p.log.slice().reverse(),
      verified:planProof(p).verified}
    return {plan,original:p.original,version:p.version,actions:terminal.has(p.state)?[]:
      ['add','redirect','stop',p.state==='running'?'pause':'resume'],
      runs:[{at:p.updated,state:p.state,goal,result:p.result||progress},
        ...p.log.slice(0,-1).reverse().map(x=>({at:x.at,result:x.text}))]}
  }
  async function observe(p,value){
    const child=p.child
    if(child.channel&&!child.received){
      if(now()<child.expires)return
      if(!child.claimed){
        delete p.child
        return note(p,'入口暂时无法领取，操作未派发。恢复后可手动继续。',0,'blocked')
      }
    }
    const row=agent.snapshot().findLast(x=>x.goalId===digest(child.key))
    if(!row){
      note(p,child.claimed?'入口已领取，回执未核实，已暂停以防重复。':'未核实派发检查点，暂停以防重复。',0,'blocked')
      return
    }
    const work=row.tool==='work'
    const issued=p.version
    const external=execute.evidence?await execute.evidence(row):undefined
    if(!current(p)||p.version!==issued||p.child!==child)return
    const run=external?.run??(work&&row.taskId?workDetail?.(row.taskId)?.find(x=>x.runId===row.runId):null)
    if(waiting.has(row.status)){
      if(['approval','paused'].includes(row.status))return note(p,'子任务等待授权或已暂停。',0,'blocked')
      p.nextAt=now()+minute
      const msg='跟进 '+(row.taskId||child.request.operation)+' · '+(clean(run?.status)||row.status)
      if(p.note!==msg)note(p,msg,minute)
      else save(p)
      return
    }
    const evidence=proof(run?.result)||proof(external?.receipt??execute.receipt?.(row))||child.evidence||safeRead(value)||
      (Number.isSafeInteger(row.resultCount)?'返回记录数 '+row.resultCount:proof(value?.literal))
    const outcome={at:now(),workSpace:row.workSpace,resultCount:row.resultCount,taskId:row.taskId,stage:child.request.goal,tool:row.tool,operation:row.operation,
      status:row.status,error:row.error,evidence,effect:row.effect,signature:child.signature}
    p.history.push(outcome)
    delete p.child
    if(row.effect&&['unverified','prepared','partial'].includes(row.status))
      return note(p,'操作结果尚未核实，已暂停以免重复。',0,'blocked')
    const message=outcome.stage+' · '+(row.status==='completed'?'已核实':row.error||row.status)
    note(p,message+(evidence&&work?' · '+evidence.slice(0,250):''))
  }
  function issue(p,key,r,routeOptions){
    const version=p.version
    const env={key,routeOptions,...(isQuery(r.tool,r.operation)?{signal:jobs.get(p)?.controller.signal}:{}),parentGoal:p.id,utterance:[p.original,...p.amendments].join('\n'),envelope:true,longPlan:true,
      valid:()=>current(p)&&p.version===version&&p.state==='running'}
    return execute.resume?execute.resume(r,env,p):execute(r,env)
  }
  async function advance(p,signal){
    if(p.child){
      if(p.child.channel)return observe(p)
      // A child without a ledger row never passed the runtime's write fence.
      // Recover only reads here. A lost work acknowledgement must be reconciled.
      const {key,request:r}=p.child
      if(isQuery(r.tool,r.operation)&&!agent.snapshot().some(x=>x.goalId===digest(key))){
        const revision=p.version
        const value=await issue(p,key,r)
        if(current(p)&&p.version===revision)await observe(p,value)
        return
      }
      return observe(p)
    }
    const initial=p.version
    let version=initial
    const revision=execute.contextRevision?.()
    const fresh=()=>current(p)&&p.version===version&&p.state==='running'&&revision===execute.contextRevision?.()
    const {original,goal,amendments,workSpace,milestones}=p
    if(p.daily!==Math.floor(now()/day)){p.daily=Math.floor(now()/day);p.used=0}
    if(p.used>=32){note(p,'已保存进度，下一周期继续。',(p.daily+1)*day-now());return}
    const evidence=p.history.slice(-60).map((x,i,all)=>({...x,time:localStamp(x.at),
      evidence:i<all.length-8?x.evidence?.slice(0,240):x.evidence}))
    const checkpoints=p.checkpoints??[]
    const input={query:[goal,...amendments].join(' '),purpose:'plan',workSpace,exclude:p.id}
    const context=await execute.context?.(input)
    if(!fresh())return
    p.used++
    const routes=agent.guide?.(p.history.at(-1))
    const data={context,routes,original,goal,amendments,workSpace,milestones,evidence,created:localStamp(p.created),
      checkpoints:checkpoints.slice(-30),schedule:p.schedule,now:localStamp(now()),last:p.note,experience:agent.experience(workSpace)}
    const tools=execute.tools?.(workSpace)??[]
    // Each read has its own persisted dispatch and receipt. On interruption
    // only completed observations survive; the model replans from them.
    let more=firstReads(p,tools)
    await agentLoop({
      async next(){
        const continuing=more.length>0
        const step=more.shift()??await decide(data,tools,signal)
        if(step.more)more=step.more
        if(!fresh())return {}
        const reason=clean(step.reason)
        if(!reason||!Array.isArray(step.milestones))throw Error('invalid proposal')
        if(!continuing)p.milestones=step.milestones.slice(0,10).map(s=>clean(s,180)).filter(Boolean)
        const adjustment=clean(step.adjustment,500)
        if(adjustment)p.log.push({at:now(),text:adjustment,kind:'adjust'})
        if(step.action==='blocked'){note(p,reason,0,'blocked');return {}}
        const result=clean(step.result,4000)
        if(step.action==='wait'){
          const until=step.nextAt?+parseLocalStamp(step.nextAt):now()+step.nextMinutes*minute
          if(!Number.isFinite(until)||until<=now())throw Error('missing time')
          p.errors=0
          if(result)p.checkpoints=[...checkpoints.slice(-79),{date:data.now,result}]
          note(p,result||reason,until-now())
          return {}
        }
        if(step.action==='finish'){
          const verified=evidence.some(x=>x.status==='completed'&&x.evidence)
          const due=!p.schedule?.until||data.now.slice(0,10)>=p.schedule.until
          const assessment=due&&verified&&result?await review({explain:true,goal:[original,...amendments].join('\n'),brief:result,
            steps:{created:data.created,now:data.now,checkpoints,schedule:p.schedule,evidence}},signal):'unverified'
          if(!fresh())return {}
          const verdict=reviewedStatus(assessment)
          const feedback=clean(assessment?.reason,160)
          if(verdict==='completed'){
            p.result=result
            note(p,assessment.match==='alternative'?'已核实替代方案 · '+feedback:'已核实整体目标。',0,'completed')
            return {}
          }
          p.rejections=(p.rejections||0)+1
          note(p,'整体验收未通过，需补足证据。'+(feedback||verdict),minute,p.rejections>=3?'blocked':'running','adjust')
          return {}
        }
        const params={...step.request}
        if(isQuery(params.tool,params.operation)&&!fields[params.operation].includes('limit'))delete params.limit
        return {request:params,reason}
      },
      async dispatch(r,{reason}){
        if(!r.workSpace?.length||r.workSpace.some(s=>!workSpace.includes(s)))throw Error('scope')
        if(!tools.some(t=>t.function.name===r.tool))throw Error('unsupported action')
        const signature=digest(JSON.stringify(Object.entries(r).filter(([k])=>k!=='context').sort()))
        if(!readonly(r)){
          const prior=p.history.filter(x=>x.effect).map(x=>({stage:x.stage,status:x.status,time:localStamp(x.at)}))
          if(p.history.some(x=>x.effect&&x.signature===signature&&x.status!=='failed')||
            !await authorize({original,amendments,proposal:r,prior},signal)){
            if(fresh())note(p,'操作超出委派范围或可能重复，未执行。',0,'blocked')
            return
          }
        }
        if(!fresh())return
        const key=p.id+'/'+(++p.sequence)
        p.child={key,request:r,signature}
        if(execute.channel?.(r)){
          // Only channel-bound actions require a live user adapter. A claim
          // is committed before handing out a key and can never be reissued.
          Object.assign(p.child,{channel:true,expires:now()+120000,routeOptions:version===initial?routes:undefined})
        }
        p.errors=0
        const adjusted=p.history.length&&p.history.at(-1).status!=='completed'
        note(p,reason+' · '+r.goal,minute,'running',adjusted?'adjust':'progress')
        if(p.child.channel){
          execute.available?.()
          return
        }
        const issued=p.version
        return {issued,value:await issue(p,key,r,version===initial?routes:undefined)}
      },
      async accept(receipt){
        if(!current(p)||receipt?.issued!==p.version)return
        await observe(p,receipt.value)
        if(more.length&&p.state==='running'&&!p.child&&p.history.at(-1)?.status==='completed'){
          version=p.version
          return {again:true}
        }
      }
    })
  }
  async function run(p,signal){
    const version=p.version
    try{await advance(p,signal)}catch(error){
      if(!current(p)||signal.aborted||p.version!==version)return
      if(error.message==='context unavailable'){
        note(p,'记忆服务暂时不可用，保留进度，稍后再检查。',minute,'running')
        return
      }
      p.errors++
      const reason=new Map([
        ['mixed batch','一批只能包含互相独立的结构化读取。其他操作逐个提出。'],
        ['invalid voice tool','参数与所选工具的定义不一致，请核对后重新规划。'],
        ['scope','上次方案使用了未授权的工作范围，重新选择目标范围内的工具。'],
        ['missing time','请提供未来有效的北京时间，格式为 YYYY-MM-DD HH:mm。'],
        ['unsupported action','上次方案不支持，请从当前可用的工具中重新选择。'],
        ['invalid operation parameters','上次查询参数不符合操作定义，请按 fields 重新构建请求。']
      ]).get(error.message)
      note(p,p.errors>=6?'多次未取得可执行方案，请检查模型或任务范围。':reason||'暂未拿到可执行方案，已保留进度。',
        minute*Math.min(60,2**p.errors),p.errors>=6?'blocked':'running')
      record('planRetry')
    }
  }
  function wake(){
    if(timer&&!closed)queueMicrotask(()=>tick().catch(()=>record('planError')))
  }
  function inflight(){
    if(jobs.size)return Promise.all([...jobs.values()].map(job=>job.done))
  }
  let receiptOffset=0
  async function flush(deliver,{limit=Infinity,onError}={}){
    const out=db.rows.filter(p=>current(p)&&(p.notify||p.withdraw?.length))
    if(!out.length)return
    const start=receiptOffset%out.length
    const batch=[...out.slice(start),...out.slice(0,start)].slice(0,limit)
    receiptOffset=(start+batch.length)%out.length
    for(const p of batch){
      if(!current(p)||(!p.notify&&!p.withdraw?.length))continue
      const version=p.version
      try{
        if(!await deliver(p.id,version)||!current(p)||p.version!==version)continue
      }catch(e){if(!onError)throw e;onError(e);continue}
      const {notify,withdraw}=p
      delete p.notify
      delete p.withdraw
      try{writeFileAtomic(file,JSON.stringify(db),0o600)}
      catch(e){Object.assign(p,{notify,withdraw});throw e}
    }
  }
  function tick(){
    const running=db.rows.filter(p=>current(p)&&!p.withdraw?.length&&!p.notify&&p.state==='running')
    // A dispatched child holds its slot even between polls and across restarts.
    // Sleeping checkpoints with no outstanding work do not occupy a slot.
    const occupied=new Set([...jobs.keys(),...running.filter(p=>p.child)])
    const due=running.filter(p=>!jobs.has(p)&&p.nextAt<=now())
      .sort((a,b)=>Number(!!b.child)-Number(!!a.child)||a.nextAt-b.nextAt)
    for(const p of due){
      if(jobs.size>=maxActiveGoals)break
      if(!p.child&&occupied.size>=maxActiveGoals)break
      occupied.add(p)
      const version=p.version
      const controller=new AbortController()
      const done=Promise.resolve().then(()=>{
        if(current(p)&&!controller.signal.aborted)return run(p,controller.signal)
      }).finally(()=>{
        jobs.delete(p)
        if(controller.signal.aborted||p.version!==version)wake()
      })
      jobs.set(p,{controller,done})
    }
    return inflight()??Promise.resolve()
  }
  function start(){
    if(timer||closed)return
    timer=setInterval(wake,15000).unref()
    wake()
  }
  function rows(){
    const rows=planRows(db,epoch())
    const ledger=rows.length?agent.snapshot():[]
    return rows.map(row=>{
      const p=find(row.id)
      if(!p)return row
      const child=p.child&&ledger.findLast(x=>x.goalId===digest(p.child.key))
      const step=p.child?.request
      const live=child?.tool==='work'&&child.taskId?workDetail?.(child.taskId)?.find(x=>x.runId===child.runId):null
      return {...row,direction:p.direction??0,progress:{
        latest:p.amendments.at(-1)?.slice(0,180),note:p.note?.slice(0,160),
        stage:p.state!=='running'?p.state:step?'executing':jobs.has(p)?'thinking':p.nextAt>now()?'waiting':'ready',
        completed:p.history.filter(x=>x.status==='completed').length,
        next:p.milestones[0],last:p.history.at(-1)?.status,
        ...(step?{child:{id:child?.taskId,tool:step.tool,status:clean(live?.status,100)||child?.status,goal:step.goal?.slice(0,120)}}:{})
      }}
    })
  }
  function claim(){
    const p=db.rows.find(x=>current(x)&&x.state==='running'&&x.child?.channel&&
      !x.child.claimed&&x.child.expires>now()&&!x.notify&&!x.withdraw?.length)
    if(!p)return
    p.child.claimed=true
    p.nextAt=p.child.expires
    save(p)
    return {id:p.id,key:p.child.key,version:p.version}
  }
  function received(id,key,version,evidence){
    const p=find(id)
    if(!p||p.state!=='running'||p.version!==version||!p.child?.claimed||p.child.key!==key||p.child.expires<=now())return false
    p.child.received=true
    if(typeof evidence==='string')p.child.evidence=clean(evidence,14000)
    p.nextAt=now()
    save(p)
    return true
  }
  return {command,change,detail,flush,tick,start,rows,inflight,claim,received,
    close(){closed=true;clearInterval(timer);for(const job of jobs.values())job.controller.abort()}}
}
