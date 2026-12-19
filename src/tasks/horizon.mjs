import {agentLoop,readonly} from './runtime.mjs'
import {migratePlans} from './plan-migration.mjs'
import {containsSecret,redact,MASK,parseLocalStamp,localStamp,writeFileAtomic} from '../infrastructure/util.mjs'
import {stateText} from '../infrastructure/storage/state.mjs'
import {planNext,checkAction} from '../mind/horizon.mjs'
import {reviewWork} from '../mind/evaluator.mjs'
import {isSensitive} from '../tools/feishu/history.mjs'
import {fields,isQuery} from './operations.mjs'
import {digest} from './goals.mjs'
import {waiting} from './store.mjs'

const minute=60000,day=1440*minute
const clean=(value,n=600)=>typeof value==='string'&&!containsSecret(value)&&!value.includes(MASK)?
  redact(value.trim()).slice(0,n):''
const proof=value=>typeof value==='string'&&!isSensitive(value)?clean(value,1800):''
const terminal=new Set(['completed','cancelled'])
// Keep bounded evidence for follow-up calls; never persist raw tool responses.
function safeRead(value){
  const data=value?.data
  if(!data)return ''
  const items=data.items?.slice(0,20).map(x=>({...(Number.isSafeInteger(x?.stars)?{stars:x.stars}:{}),...Object.fromEntries(
    ['id','ref','title','summary','text','value','time','publishedAt','start','end','status','state','host','category','source','feed','at','url','updatedAt','license']
      .filter(k=>typeof x?.[k]==='string'&&x[k]&&!isSensitive(x[k])).map(k=>[k,clean(x[k],240)]))}))
  const evidence={items,count:data.count,total:data.total,content:proof(data.content)||undefined,
    cursor:value.meta?.cursor,scope:value.meta?.scope,more:value.meta?.hasMore,partial:value.meta?.partial,
    acknowledged:data.acknowledged||data.changed}
  const json=JSON.stringify(evidence)
  return json==='{}'?'':clean(json,14000)
}
export function planRows(db,epoch){
  return (db?.rows??[]).filter(p=>(p.epoch??0)===(epoch??0)).map(p=>({
    id:p.id,runId:p.id,tool:'plan',title:p.goal,workSpace:p.workSpace,state:p.state,
    at:p.updated,endedAt:p.endedAt,status:p.note,nextAt:p.nextAt,created:p.created,verified:p.history.filter(x=>x.status==='completed').length,summary:p.result?.slice(0,450)
  }))
}

// The parent owns timing and evidence. The normal runtime owns each child,
// its deduplication key, executor receipt and recovery after interruption.
export function horizon({file,agent,execute,workDetail,epoch=()=>0,now=Date.now,
  decide=planNext,authorize=checkAction,review=reviewWork,record=()=>{}}){
  const db=JSON.parse(stateText(file)??'{"rows":[]}')
  if(!Array.isArray(db.rows)||db.rows.some(p=>!p?.id||!Array.isArray(p.log)||!Array.isArray(p.history)))
    throw Error('invalid plans')
  if(migratePlans(db))writeFileAtomic(file,JSON.stringify(db),0o600)
  let busy,closed=false,timer
  const current=p=>!closed&&p.epoch===epoch()&&db.rows.includes(p)
  function save(p){
    db.rows=db.rows.filter(x=>x.epoch===epoch())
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
    save(p)
    if(state!=='running')agent.settle('plan',p.id,state==='blocked'?'paused':state,p.id)
  }
  const find=id=>db.rows.find(p=>p.id===id&&current(p))
  function change(id,version,action,text){
    const p=find(id)
    if(!p||terminal.has(p.state)||p.version!==version)return '计划已变化，请刷新后查看。'
    if(action==='stop'||action==='pause'){
      note(p,action==='stop'?'已停止后续安排。':'已暂停后续安排。',0,action==='stop'?'cancelled':'paused')
      return p.note+(p.child?'已派出的子任务仍可在任务中心单独管理。':'')
    }
    if(action!=='resume'){
      const input=clean(text,1200)
      if(!input||p.amendments.join('\n').length+p.original.length+input.length+1>4800)return '补充内容无法安全保存，未修改。'
      p.amendments.push(input)
      p.milestones=[]
    }
    p.errors=p.rejections=0
    note(p,action==='resume'?'已恢复，先核对已完成的步骤。':'更新要求 · '+p.amendments.at(-1),0,'running',action==='resume'?'progress':'adjust')
    agent.settle('plan',id,'pending',id,now()+30*day,true)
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
      return {changed:true,literal:change(p.id,p.version,r.operation,original)}
    }
    if(r.target||original!==utterance.trim())return {status:'blocked',literal:'无法完整保存委派，未启动。'}
    const id='plan:'+digest(key)
    let p=find(id)
    if(!p){
      p={id,epoch:epoch(),original,goal:r.goal,workSpace:r.workSpace?.length?r.workSpace:['personal'],
        created:now(),version:0,sequence:0,errors:0,amendments:[],milestones:[],history:[],log:[]}
      db.rows.push(p)
      try{note(p,'已接收，准备拆分阶段。')}catch(e){db.rows.pop();throw e}
    }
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
      verified:p.history.filter(x=>x.status==='completed').length}
    return {plan,original:p.original,version:p.version,actions:terminal.has(p.state)?[]:
      ['add','redirect','stop',p.state==='running'?'pause':'resume'],
      runs:[{at:p.updated,state:p.state,goal,result:p.result||progress},
        ...p.log.slice(0,-1).reverse().map(x=>({at:x.at,result:x.text}))]}
  }
  function observe(p,value){
    const child=p.child
    const row=agent.snapshot().findLast(x=>x.goalId===digest(child.key))
    if(!row){
      note(p,'未核实派发检查点，暂停以防重复。',0,'blocked')
      return
    }
    const work=row.tool==='work'
    const run=work&&row.taskId?workDetail?.(row.taskId)?.find(x=>x.runId===row.runId):null
    if(waiting.has(row.status)){
      if(['approval','paused'].includes(row.status))return note(p,'子任务等待授权或已暂停。',0,'blocked')
      p.nextAt=now()+minute
      const msg='跟进 '+(row.taskId||child.request.operation)+' · '+(clean(run?.status)||row.status)
      if(p.note!==msg)note(p,msg,minute)
      else save(p)
      return
    }
    const evidence=proof(run?.result)||proof(execute.receipt?.(row))||safeRead(value)||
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
    const env={key,routeOptions,parentGoal:p.id,utterance:[p.original,...p.amendments].join('\n'),envelope:true,longPlan:true,
      valid:()=>current(p)&&p.version===version&&p.state==='running'}
    return execute.resume?execute.resume(r,env,p):execute(r,env)
  }
  async function advance(p){
    if(p.child){
      // A child without a ledger row never passed the runtime's write fence.
      // Recover only reads here. A lost work acknowledgement must be reconciled.
      const {key,request:r}=p.child
      if(isQuery(r.tool,r.operation)&&!agent.snapshot().some(x=>x.goalId===digest(key))){
        const revision=p.version
        const value=await issue(p,key,r)
        if(current(p)&&p.version===revision)observe(p,value)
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
    p.used++
    const evidence=p.history.slice(-60).map((x,i,all)=>({...x,time:localStamp(x.at),
      evidence:i<all.length-8?x.evidence?.slice(0,240):x.evidence}))
    const checkpoints=p.checkpoints??[]
    const context=await execute.context?.({query:[goal,...amendments].join(' '),purpose:'plan',workSpace,exclude:p.id})
    if(!fresh())return
    const routes=agent.guide?.(p.history.at(-1))
    const data={context,routes,original,goal,amendments,workSpace,milestones,evidence,created:localStamp(p.created),
      checkpoints:checkpoints.slice(-30),schedule:p.schedule,now:localStamp(now()),last:p.note,experience:agent.experience()}
    const tools=execute.tools?.(workSpace)??[]
    // Each read has its own persisted dispatch and receipt. On interruption
    // only completed observations survive; the model replans from them.
    let more=[]
    await agentLoop({
      async next(){
        const step=more.shift()??await decide(data,tools)
        if(step.more)more=step.more
        if(!fresh())return {}
        const reason=clean(step.reason)
        if(!reason||!Array.isArray(step.milestones))throw Error('invalid proposal')
        p.milestones=step.milestones.slice(0,10).map(s=>clean(s,180)).filter(Boolean)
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
          const verdict=due&&verified&&result?await review({goal:[original,...amendments].join('\n'),brief:result,
            steps:{created:data.created,now:data.now,checkpoints,schedule:p.schedule,evidence}}):'unverified'
          if(!fresh())return {}
          if(verdict==='completed'){p.result=result;note(p,'已核实整体目标。',0,'completed');return {}}
          p.rejections=(p.rejections||0)+1
          note(p,'整体验收未通过，需补足证据。'+verdict,minute,p.rejections>=3?'blocked':'running','adjust')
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
            !await authorize({original,amendments,proposal:r,prior})){
            if(fresh())note(p,'操作超出委派范围或可能重复，未执行。',0,'blocked')
            return
          }
        }
        if(!fresh())return
        const key=p.id+'/'+(++p.sequence)
        p.child={key,request:r,signature}
        p.errors=0
        const adjusted=p.history.length&&p.history.at(-1).status!=='completed'
        note(p,reason+' · '+r.goal,minute,'running',adjusted?'adjust':'progress')
        const issued=p.version
        return {issued,value:await issue(p,key,r,version===initial?routes:undefined)}
      },
      accept(receipt){
        if(!current(p)||receipt?.issued!==p.version)return
        observe(p,receipt.value)
        if(more.length&&p.state==='running'&&!p.child&&p.history.at(-1)?.status==='completed'){
          version=p.version
          return {again:true}
        }
      }
    })
  }
  async function cycle(){
    const due=db.rows.filter(p=>current(p)&&p.state==='running'&&p.nextAt<=now()).sort((a,b)=>a.nextAt-b.nextAt)
    for(const p of due.slice(0,2)){
      if(!current(p)||p.state!=='running'||p.nextAt>now())continue
      const version=p.version
      try{await advance(p)}catch(error){
        if(!current(p)||p.version!==version)continue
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
  }
  function tick(){
    if(!busy)busy=cycle().finally(()=>{busy=null})
    return busy
  }
  function start(){
    if(timer)return
    timer=setInterval(()=>tick().catch(()=>record('planError')),15000).unref()
    queueMicrotask(()=>tick().catch(()=>record('planError')))
  }
  return {command,change,detail,tick,start,rows:()=>planRows(db,epoch()),inflight:()=>busy,
    close(){closed=true;clearInterval(timer)}}
}
