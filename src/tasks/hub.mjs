import {practice,measurement,obstacle} from './practice.mjs'
import {research} from './research.mjs'
import {randomUUID} from 'node:crypto'
import {mobileDialogue} from '../tools/mobile/dialogue.mjs'
import {directWechatEnabled} from '../tools/mobile/messages.mjs'
import {reviewCoverage} from '../mind/evaluator.mjs'
import {goalStatus,independent,taskIdentity} from './goals.mjs'
import {taskState} from './state.mjs'
import {selectRows,card,latest,runEvidence} from './overview.mjs'
import {agentRuntime,agentLoop} from './runtime.mjs'
import {resultStore} from './results.mjs'
import {structuredTools} from './structured.mjs'
import {isQuery,reads} from './operations.mjs'
import {personalTools,reminderTurn} from './personal.mjs'
import {memoryTurn} from './memory.mjs'
import {projectMatch} from './projects.mjs'
import {availableTools,request,sharedTool} from './contract.mjs'
import {matches,sessions} from './sessions.mjs'
import {outbound} from '../tools/work/policy.mjs'
import {containsSecret,MASK} from '../infrastructure/util.mjs'
import {appKey} from '../tools/mobile/app-pages.mjs'

// Remember references, never results or authorities. All channels for this owner
// share a core. Only resolve an observation back to the same run.
const focus=new WeakMap()

// The adapters own state and receipts. References are scoped to the executor.
// Observation never acquires a write capability on an external session.
export function taskHub({core,memory,mobile,feed,clients,background=false,checkCoverage=reviewCoverage,external=sessions,record=()=>{},version=()=>6}){
  const results=memory.toolResults??resultStore({epoch:memory.memoryEpoch})
  const structured=structuredTools(clients)
  const agent=memory.agent??agentRuntime({epoch:memory.memoryEpoch})
  const stateReader=memory.taskState??taskState({core,memory,agent})
  const {phoneRows,workRows}=stateReader
  function capture(){
    const mobile=core.snapshot?.()
    const board=stateReader.snapshot({mobile})
    return {mobile,board,observed:current(board)}
  }
  function current(board=stateReader.snapshot()){
    const {work,phone,items}=board
    const byId=new Map(items.map(x=>[x.id,x]))
    const recent=phone.filter(x=>x.state==='running'||x.state==='paused'||!!x.summary||((x.execution||x.data)&&Date.now()-(x.endedAt||x.at)<1800000))
    const active=items.filter(x=>x.group==='running')
    const running=new Set(active.map(x=>x.id))
    const rows=[...items.filter(x=>x.tool==='plan').slice(0,8),...active,...work.filter(x=>!running.has(x.id)).slice(0,8),...recent.filter(x=>!running.has(x.id))]
      .map(x=>byId.get(x.id))
    const pinned=focus.get(core)
    if(pinned && pinned.epoch===memory.memoryEpoch?.()){
      for(const [id,run] of pinned.refs){
        const item=byId.get(id)
        if(item && item.runId===run)rows.unshift({...item,lastObserved:true})
      }
    }
    return [...new Map(rows.reverse().map(x=>[x.id,x])).values()].reverse()
  }
  async function collect({scope,target,query,state,workSpace,project=workSpace},{signal,textChannel,localOnly,paired,longPlan}={}){
    const epoch=memory.memoryEpoch?.()
    const index=memory.workspaceIndex
    const wanted=project
    if(index)project=undefined
    const sources=[],unavailable=[]
    if(['work','sessions','all'].includes(scope) && !target?.startsWith('work:') && (!localOnly||target?.startsWith('herdr:')||target?.startsWith('codex:'))){
      const publish=!target&&!query&&!wanted?.length&&scope==='all'?stateReader.scan():null
      const other=await Promise.resolve().then(()=>external({query,target,project,paired,...(index?{evidence:index.evidence}:{})})).catch(()=>({items:[],unavailable:['外部会话']}))
      signal?.throwIfAborted()
      publish?.(other.items)
      sources.push(other.items)
      unavailable.push(...(other.unavailable??[]))
    }
    signal?.throwIfAborted()
    if(epoch!==memory.memoryEpoch?.())throw Error('stale observation')
    const board=scope==='life'?null:stateReader.snapshot({includeTitle:!textChannel})
    if((!project?.length||project.includes('personal')) && (scope==='mobile'||scope==='all'))
      sources.push(board.phone.filter(x=>matches(query,x.id,x.app,x.goal,x.summary,x.execution,query&&!textChannel&&!longPlan?memory.taskDialog?.context?.(x.id)?.original:undefined)))
    if(scope==='life' && (!project?.length || project.includes('personal'))){
      sources.push((memory.lifePlans?.()||[]).filter(x=>matches(query,x.id,x.text))
        .map(x=>({...x,workSpace:['personal'],tool:'life',readOnly:true})))
    }
    if(scope==='work'||scope==='sessions'||scope==='all'){
      if(!memory.taskObserve && !memory.taskSnapshot)unavailable.push('工作入口')
      sources.push(query?latest(workRows({includeTitle:!textChannel,target,project,query})).flatMap(hit=>{
        const current=board.work.find(x=>x.id===hit.id)
        return current && projectMatch(project,current.project)?[current]:[]
      }):board.work.filter(x=>projectMatch(project,x.project)))
    }
    if(scope==='all')sources.push(board.tools.filter(x=>(!project?.length||x.tool==='plan'&&projectMatch(project,x.workSpace))&&matches(query,x.id,x.tool,x.operation,x.title)))
    let all=sources.flat().filter(x=>!target||x.id===target)
    if(index){
      if(!target && !query && scope==='all' && !localOnly)void index.update(all).catch(()=>record('workspaceClassificationFailed'))
      all=all.map(index.decorate).filter(x=>projectMatch(wanted,x.workSpace)||projectMatch(wanted,x.project))
    }
    return {...selectRows(all,state),unavailable}
  }
  async function overview(){
    const board=await collect({scope:'all'},{paired:true})
    const tasks=selectRows(board.items.filter(x=>!x.readOnly))
    const sessions=selectRows(board.items.filter(x=>x.readOnly))
    const progress=agent.progress?.()
    const insights={mobile:practice(phoneRows()),review:core?.reviewed?.(),progress}
    return {insights,list:{...board,items:board.items.map(card)},tasks:{...tasks,items:tasks.items.map(card)},sessions:{...sessions,items:sessions.items.map(card)},unavailable:board.unavailable}
  }
  async function detail(id){
    const {items,unavailable}=await collect({scope:'all',target:id},{localOnly:true,paired:true})
    const current=items[0]
    if(!current)return unavailable.length?{unavailable}:null
    if(current.tool==='plan')return {task:card(current),...memory.horizon.detail(id)}
    let runs
    if(id.startsWith('work:'))runs=memory.taskDetail?.(id)
    else if(current.app || id.startsWith('mobile:')){
      runs=phoneRows().filter(x=>x.id===id).map(x=>{
        const stats=x.learning
        const goal=x.goal||x.action
        const result=x.summary||({verified:'手机已核实操作结果',receipt:'已收到设备回执，最终结果未核实',interrupted:'操作中断，未核实结果','not-dispatched':'操作未派发'})[x.state]
        return {runId:x.runId,at:x.at,endedAt:x.endedAt,goal,state:x.state,result:[result||x.status,x.execution].filter(Boolean).join('\n')||undefined,acceptance:x.outcome,
          metrics:measurement(x),status:x.status,process:stats?'操作 '+stats.steps+' 步，复用 '+stats.reused+' 步，恢复 '+stats.resumes+' 次':undefined}
      })
    }else if(!current.readOnly){
      runs=agent.snapshot().filter(x=>taskIdentity(x)===id).reverse().map(x=>({
        at:x.at,endedAt:x.endedAt,state:x.status,goal:x.tool+' · '+x.operation,
        result:[x.resultCount!=null?'返回 '+x.resultCount+' 条记录':({completed:'已执行完成',failed:'执行失败',unverified:'未核实结果',partial:'只完成了部分目标'})[x.status],runEvidence(x).execution].filter(Boolean).join('\n')||undefined,
        metrics:{attempts:x.attempts,advice:x.advice,reason:obstacle(x)},
        process:x.operation+' · 尝试 '+x.attempts+' 次'+(x.replanned?' · 已调整方案':'')
      }))
    }
    let options={}
    if(id.startsWith('work:'))options=memory.taskOptions?.(id)||{}
    else if(current.app && current.resumable && current.goal){
      options={version:current.runId,actions:current.state==='paused'?['pause']:current.state==='running'?['pause','add','redirect']:['resume','add','redirect']}
    }
    const ledger=agent.snapshot()
    const match=ledger.findLast(x=>x.taskId===id)
    const siblings=match?.required?ledger.filter(x=>x.goalId===match.goalId):[]
    const goal=siblings.length?{id:match.goalId,status:goalStatus(siblings),
      steps:siblings.map(({stepId,taskId,tool,status})=>({stepId,taskId,tool,status}))}:undefined
    return {task:card(current),...(goal?{goal}:{}),runs:runs||[],original:runs?.at(-1)?.original,...options}
  }
  function change(data,action,text,key){
    const {id,app}=data.task
    if(data.task.tool==='plan')return memory.horizon.change(id,data.version,action,text)
    if(id.startsWith('work:'))return memory.taskChange(data,action,text,key)
    const task=phoneRows().find(x=>x.id===id)
    if(!task?.resumable||task.runId!==data.version||!task.goal||task.state!==data.task.state)return '手机任务状态变化，请刷新。'
    if(action==='pause'){
      if(core.plans.get(task.runId)?.taskId!==id)return '该任务已结束。'
      return mobile.cancel(text,{app:appKey(app),runId:task.runId})==='selected'?'已暂停，保留了只读目标。':'未能暂停。'
    }
    const goal=action==='resume'?task.goal:task.goal+'\n'+(action==='add'?'补充要求':'调整方向')+'：'+text
    const result=phone({operation:action==='resume'?'resume':'update',app,target:id,goal,context:'仅继续原只读任务，不执行写操作。',access:'read'},
      {utterance:text,observed:[task]})
    return result.literal

  }
  async function observe(input,env){
    if(input.scope==='growth')return {items:[],growth:agent.progress(input.workSpace),unavailable:[]}
    const epoch=memory.memoryEpoch?.()
    const {items:all,total,counts,unavailable}=await collect(input,env)
    const items=all.slice(0,24)
    const diagnostics={scope:input.scope,state:input.state||'all',filtered:!!input.query,counts,unavailable}
    if(!env.longPlan)focus.set(core,{epoch,refs:items.filter(x=>!x.readOnly).slice(0,6).map(x=>[x.id,x.runId])})
    return {items,total,counts,unavailable,truncated:total>items.length,meta:{diagnostics}}
  }
  function work(r,{key,utterance,revision,observed,longPlan}){
    if(longPlan&&r.operation==='start')return memory.planSubmit?.(key,r)??{status:'blocked',literal:'工作入口不可用。'}
    if(r.operation==='start'){
      if(r.target || !memory.voiceSubmit)return {literal:'未能建立新的工作会话。'}
      // Do not copy private conversational context or widen outbound permission.
      return core.watch(core.jobs.draft(key,r.goal,null,outbound(utterance)||outbound(r.goal),undefined,r.workSpace??r.project,...(memory.taskDialog?[utterance]:[])))
    }
    const row=observed?.find(x=>x.id===r.target && !x.readOnly) ??
      (r.target && utterance.includes(r.target)?latest(workRows({target:r.target}))[0]:undefined)
    if(!row || row.id!==r.target || !(projectMatch(r.workSpace??r.project,row.project)||projectMatch(r.workSpace??r.project,row.workSpace)) || !r.target.startsWith('work:') || !memory.taskControl)
      return {literal:'没有找到唯一可管理的工作会话，请说明是哪一件。'}
    if(latest(workRows({target:r.target}))[0]?.runId!==row.runId || revision!==memory.taskRevision?.())return {literal:'任务状态刚刚变化，未修改，请重新核对。'}
    const kind={stop:'stop',update:'redirect',resume:'resume'}[r.operation]
    if(kind!=='stop' && outbound(utterance))return {literal:'对外消息需要单独交代并确认。'}
    return core.jobs.manage({kind,id:row.runId??Number(r.target.slice(5)),text:kind==='stop'?'':r.goal},key)
  }
  function phone(r,{utterance,previous,observed=[]}){
    if(version()<4)return {literal:'独立屏没有连接，未执行。'}
    const rows=phoneRows()
    const target=r.target && rows.find(x=>x.id===r.target)
    const app=appKey(r.app||target?.app||previous?.app)
    if(!app || app.length>48 || r.target && (!target || target.app!==app ||
        !utterance.includes(r.target) && !observed.some(x=>x.id===target.id && x.runId===target.runId)))
      return {literal:'没有核对到对应的手机任务，请重新查看进度。'}
    const live=[...core.plans.values()].find(p=>appKey(p.app)===app && !p.forgotten)
    if(target && live && target.id!==live.taskId)return {literal:'这个应用正在处理另一件事，没有改动。'}
    if(r.operation==='start' && target)return {literal:'新任务不能覆盖已有任务编号。'}
    if(r.operation==='resume'){
      if(!target?.resumable || !target.goal)return {literal:'只能恢复有原始目标的只读任务。'}
      if(live)return {literal:'这件事还在处理中。'}
      r={tool:'mobile',app,goal:target.goal,context:'恢复之前的只读目标，请从当前页面重新核实。',operation:'resume',access:'read'}
    }
    if(r.operation==='stop'){
      const result=mobile.cancel(utterance,{app})
      return {changed:result==='selected',literal:result==='selected'?'已请求停止。':'没有找到正在执行的对应任务。'}
    }
    if(r.operation==='handoff'){
      const problem=mobile.handoff(app,previous,r.ordinal==null?undefined:r.ordinal-1,true)
      record(problem?'handoffBlocked':'handoffDispatched')
      if(problem)return {literal:problem}
      const dispatched=[...core.plans].findLast(([,p])=>appKey(p.app)===app)
      return {pending:true,id:dispatched?.[1].taskId,runId:dispatched?.[0]}
    }
    if(live && (!live.readOnly || live.orphan))return {literal:'该应用的上一个操作还没有核实，未重复执行。'}
    if(live && live.goal===r.goal && (!r.access || r.access==='read'))return {literal:'这个目标已经在执行。'}
    const prior=r.operation==='resume'?target:r.operation==='update' && (target||live||rows.find(x=>x.app===app && x.summary))
    const permission={}
    const quoted=value=>typeof value==='string' && value.trim() && utterance.includes(value)
    if(r.access==='operate'){
      for(const capability of ['cart','checkout','freeOption'])if(quoted(r[capability]))permission[capability]=true
      if(r.cart && !permission.cart || r.checkout && !permission.checkout || r.freeOption && !permission.freeOption)
        return {literal:'没有核实本次授权，未执行写入。'}
    }
    if(quoted(r.show))permission.showResult=true
    if(permission.showResult && permission.cart && permission.checkout)permission.reviewTransfer=true
    const readOnly=!r.access||r.access==='read'
    const taskId=target?.id || prior?.taskId || prior?.id
    const plan={app,...(r.workSpace?.length?{workSpace:r.workSpace}:{}),goal:r.goal,objective:true,context:r.context,readOnly,taskId,
      previous:prior?{app,goal:prior.goal,summary:prior.summary}:undefined,
      semantic:{permission,openOnly:r.access==='open',...(readOnly && r.routine?{routine:r.routine}:{})}}
    // Keep the user's naming and scope available when the model paraphrases
    // a read request. This context cannot add execution permissions.
    if(readOnly && r.operation==='start' && typeof utterance==='string' && utterance &&
        utterance!==r.goal && utterance.length<=400 && !containsSecret(utterance) && !utterance.includes(MASK)){
      plan.context='本人原话（对象、归属和限制以此为准）'+JSON.stringify(utterance)+'\n补充背景 '+r.context
    }
    if(prior && readOnly){
      const last=rows.find(x=>x.runId===prior.runId)||prior
      if(last.execution)plan.context={background:r.context,previousGoal:last.goal,attempts:last.execution,receipt:last.summary,
        note:'以最新目标为准。依据上次障碍换路，先核实当前页。历史不能授权写入。'}
    }
    if(r.search && r.goal.includes(r.search) && (quoted(r.search) || prior?.goal?.includes(r.search)))plan.query=r.search
    const command=mobile.start(plan)
    if(!command)return {literal:'手机任务通道没有连接，未能派发。'}
    record(readOnly?'phoneReadDispatched':'phoneDispatched')
    const job=core.plans.get(command.id)?.job
    return {id:taskId||'mobile:'+command.id,runId:command.id,...(job?{deadline:job.deadline,paused:!!job.paused}:{}),literal:prior?'已把调整后的目标交给手机。':'已把任务交给手机。'}
  }
  async function readFeishu(r,{key,utterance,scope='private',signal}){
    if(!memory.resolveGroup || !memory.voiceSubmit)return {literal:'飞书查询入口未连接。'}
    if(r.to && !utterance.includes(r.to))return {literal:'请说一下要查看的群名。'}
    const epoch=memory.memoryEpoch?.()
    const plan=await memory.resolveGroup(utterance,scope,'group',signal,r)
    signal?.throwIfAborted()
    if(epoch!==memory.memoryEpoch?.())return {literal:'上下文已变化，未查询。'}
    if(plan?.literal)return plan
    if(!plan?.task || !plan.group)return {literal:'没有核实到要查询的飞书会话。'}
    const spaces=(plan.group.profiles||[plan.group.profile]).map(profile=>profile?'studio':'alpha')
    return core.jobs.draft(key,plan.task,plan.group,false,undefined,[...new Set(spaces)],utterance)
  }
  function feishu(r,env){
    if(r.operation==='read')return core.watch(readFeishu(r,env))
    if(r.operation==='messages.reply'){
      try{r={...r,reply:env.trace.resolve(r.target,'message')}}
      catch{return {status:'failed',error:{code:'stale_ref'},literal:'原消息引用已失效，没有回复。'}}
    }
    const {key,utterance,signal,textChannel}=env
    if(!memory.feishuDraft || !key || !utterance || !r.body.trim() ||
      !r.reply && (!r.to.trim() || !utterance.includes(r.to)) || !utterance.includes(r.body))
      return {literal:'请说清楚飞书收件人和完整正文，没有发送。'}
    return core.watch(memory.feishuDraft(key,r,signal).then(item=>{
      if(!item.approve || textChannel || env.longPlan)return item.receipt
      return core.jobs.confirmDraft(item,item.preview)
    }))
  }
  const executors={plan:(r,env)=>memory.horizon?.command(r,env)??{status:'blocked',literal:'长期计划尚未就绪。'},...personalTools({memory,core,feed}),observe,mobile:phone,work,feishu,
    confirm:(_,{utterance})=>core.jobs.consume(utterance)??{literal:'没有可确认的任务。'},
    life:async(r,{now})=>{
      if(!Number.isFinite(now))throw Error('invalid clock')
      const run=memory[r.operation]
      if(typeof run!=='function')throw Error('missing life executor')
      if(r.target && !memory.lifePlans?.().some(x=>x.id===r.target && x.state==='active' && x.goal===r.goal))
        return {id:r.target,runId:now,state:'stale'}
      const before=memory.lifeProgress?.()
      await run.call(memory,now,r,options=>research({...options,execute}))
      if(before){
        const changed=JSON.stringify(before)!==JSON.stringify(memory.lifeProgress())
        return {id:r.target||'life:'+r.operation,runId:now,state:changed?'updated':'idle'}
      }
      return {id:r.target||'life:'+r.operation,runId:now,state:'checked'}
    },
    memory:(r,env)=>(env.notes??memoryTurn(memory,env.utterance,env.signal))(r)}
  // Device receipts are owned by the same worker as interactive dispatch.
  // Reuse its contact, exact-text, and preference checks even without a call.
  async function message(r,{utterance,valid}){
    const draft=mobileDialogue(null,{think:async()=>({execution:r}),enabled:directWechatEnabled,directory:mobile.directory})
    const item=await draft.resolve(utterance)
    if(!item?.send&&!item?.lookup)return {status:'blocked',literal:item?.literal||'消息信息不足。'}
    if(!valid()||[...core.plans.values()].some(x=>x.app==='微信'&&!x.orphan))return {status:'blocked'}
    const taskId='mobile:'+randomUUID()
    if(!mobile.wechat({...item,taskId}))return {status:'blocked'}
    const runId=[...core.plans].find(([,p])=>p.taskId===taskId)?.[0]
    return runId?{taskId,runId,pending:true}:{status:'unverified'}
  }
  const device={}
  if(mobile?.wechat)Object.assign(device,{lookup:message,compose:message})
  if(mobile?.dispatch)device.selfCheck=()=>{
    if([...core.plans.values()].some(p=>p.selfCheck&&!p.orphan))return {status:'blocked'}
    const id=randomUUID(),taskId='mobile:'+id
    return mobile.dispatch({id,selfCheck:true},{app:'手机自检',goal:'检查锁屏状态与电量',selfCheck:true,taskId})?
      {pending:true,taskId,runId:id,deadline:core.plans.get(id)?.until}:{status:'blocked'}
  }
  const internal=Symbol('life')
  function runLife(input,now){
    return agentLoop({background:true,next:()=>({request:input}),
      dispatch:r=>execute(r,{now,[internal]:true}),accept:output=>({output})})
  }
  function execute(input,env={}){
    const r=request(input,{background:background||!!env[internal]})
    if(env.textChannel && !sharedTool(r.tool))throw Error('unsupported text tool')
    env.signal?.throwIfAborted()
    const session=env.session??agent.session(env.key)
    return session.run(r,env,taskId=>{
      const trace=results.begin(r,agent.adapterScore,taskId)
      const context={...env,trace}
      if(isQuery(r.tool,r.operation)||r.tool==='folo' && r.operation==='entries.markRead')
        return structured(r,context).then(trace.finish)
      const handler=executors[r.tool]||env.adapters?.[r.tool]
      if(!handler)throw Error('executor unavailable')
      const value=handler(r,context)
      if(!env.envelope)return value
      return value?.then?value.then(trace.finish):trace.finish(value)
    })
  }
  // Each wake uses a fresh runtime key. Keep only in-process, version-checked
  // read handles across adjacent steps. A restart requires another observation.
  const contexts=new WeakMap()
  execute.contextRevision=memory.contextRevision
  execute.context=memory.planningContext??memory.contextFor
  execute.receipt=row=>row.executor==='mobile'?phoneRows().find(x=>x.runId===row.runId)?.summary:undefined
  execute.tools=scopes=>availableTools(name=>name!=='plan'&&name!=='confirm'&&
    (Object.hasOwn(reads,name)||Object.hasOwn(executors,name)||Object.hasOwn(device,name)||memory.liveTools?.has(name)),scopes)
  execute.resume=(r,env,owner)=>{
    let refs=contexts.get(owner)
    if(!refs||refs.utterance!==env.utterance){
      refs={utterance:env.utterance}
      contexts.set(owner,refs)
    }
    if(r.tool==='memory'&&r.operation==='get')refs.notes=memoryTurn(memory,env.utterance)
    if(r.tool==='reminder'&&r.operation==='list')refs.reminders=reminderTurn(memory,env)
    if(r.tool==='observe'){refs.observed=[];refs.revision=memory.taskRevision?.()}
    const run=turn({...env,...refs,adapters:{...device,...Object.fromEntries(memory.liveTools??[])},previous:core.recent?.()})
    return Promise.resolve(run(r)).then(value=>{
      if(r.tool==='observe')refs.observed=value?.data?.items||[]
      return value
    })
  }
  function turn(env){
    const session=agent.session(env.key)
    const notes=env.notes??memoryTurn(memory,env.utterance,env.signal)
    const reminders=env.reminders??reminderTurn(memory,env)
    const run=(input,extra)=>{
      const before=memory.memoryEpoch?.()
      const result=execute(input,{...env,...extra,notes,reminders,envelope:true,session})
      if(!memory.taskDialog || ['observe','memory','life','work'].includes(input.tool))return result
      const remember=value=>{
        if(before===memory.memoryEpoch?.()){
          try{memory.taskDialog.remember(value?.taskId||value?.id,env.utterance,input)}catch{record('taskNoteFailed')}
        }
        return value
      }
      return result?.then?result.then(remember):remember(result)
    }
    run.parallel=async(inputs,{adapters={},onPrepared}={})=>{
      const requests=inputs.map(input=>request(input))
      independent(requests)
      const apps=requests.filter(r=>r.tool==='mobile'||r.tool==='compose').map(r=>appKey(r.tool==='compose'?'微信':r.app))
      if(new Set(apps).size!==apps.length || requests.some(r=>r.tool==='compose'&&(!onPrepared||!adapters.compose)))throw Error('conflicting app operations')
      if(requests.some(r=>r.tool==='selfCheck')&&!adapters.selfCheck)throw Error('phone check unavailable')
      if(env.textChannel&&requests.some(r=>!sharedTool(r.tool)))throw Error('unavailable tool')
      env.signal?.throwIfAborted()
      const branches=session.batch(requests)
      // Review is independent of the executors and cannot authorize a write.
      const audit=Promise.resolve().then(()=>checkCoverage(env.utterance,requests))
        .catch(()=>'unverified').then(session.coverage)
      const outcomes=await Promise.allSettled(requests.map(async(r,i)=>{
        const branch=branches[i]
        const v=await run(r,{branch,key:branch.key,adapters})
        if(v?.send||v?.lookup)return onPrepared?.(v)??{literal:'未能派发。'}
        return v
      }))
      const results=outcomes.map(x=>x.status==='fulfilled'?x.value:{status:'unverified'})
      const summaries=results.map((v,i)=>{
        const r=requests[i]
        const name=r.app||({work:'工作',feishu:'飞书',folo:'FOLO',observe:'任务',compose:'微信',selfCheck:'手机自检'})[r.tool]||r.tool
        const count=v?.data?.count??v?.data?.items?.length??v?.items?.length
        const status=v?.meta?.runtime?.status??v?.status
        const prefix=v?.meta?.scope==='checked_page'?'本页核实到':'查到'
        const note=v?.literal || (status==='partial'?'只核实了部分结果':
          status==='completed'&&Number.isSafeInteger(count)?prefix+count+'条':
          status==='completed'?'已核实':v?.pending?'处理中':'结果待核实')
        return name+'，'+note
      })
      const coverage=await audit
      if(coverage==='partial'||coverage==='failed')summaries.push('分工可能遗漏或偏离了你的要求，我还不能确认整体完成')
      return {goalId:session.goalId,coverage,literal:summaries.join('。'),results}
    }
    run.runtime=session
    return run
  }
  return {runLife,stateReader,detail,change,overview,current,capture,execute,turn,references:results.references,experience:agent.experience}
}
