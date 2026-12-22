import {practice,measurement,obstacle} from './practice.mjs'
import {goalProof,taskIdentity} from './goals.mjs'
import {selectRows,card,latest,runEvidence,taskBoard,currentTask} from './overview.mjs'
import {isQuery} from './operations.mjs'
import {projectMatch} from './projects.mjs'
import {matches} from './sessions.mjs'
import {runtimeHealth} from './health.mjs'

// Shared read model for paired clients and foreground/background observations.
// All commands and authorization remain in the hub.
export function boardReader({stateReader,memory,core,agent,external,record}){
  const {phoneRows,workRows}=stateReader
  async function collect({scope,target,query,state,workSpace,project=workSpace},{signal,textChannel,localOnly,paired,longPlan,passive,browse}={}){
    const epoch=memory.memoryEpoch?.()
    const index=memory.workspaceIndex
    const wanted=project
    if(index)project=undefined
    const sources=[],unavailable=[]
    const remoteTarget=/^(herdr|codex|claude):/.test(target)
    const localTarget=target&&(target.startsWith('mobile:')||target.startsWith('tool:')||target.startsWith('plan:')||target.startsWith('work:'))
    if(['work','sessions','all'].includes(scope)&&!localTarget&&(!localOnly||remoteTarget)){
      const publish=!target&&!query&&!wanted?.length&&scope==='all'?stateReader.scan():null
      const other=await Promise.resolve().then(()=>external({query,target,project,paired,passive,browse,...(index?{evidence:index.evidence}:{})})).catch(()=>({items:[],unavailable:['外部会话']}))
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
      if(!memory.taskObserve && !memory.taskSnapshot && (!target||target.startsWith('work:')))unavailable.push('工作入口')
      sources.push(query?latest(workRows({includeTitle:!textChannel,target,project,query})).flatMap(hit=>{
        const current=board.work.find(x=>x.id===hit.id)
        return current && projectMatch(project,current.project)?[current]:[]
      }):board.work.filter(x=>projectMatch(project,x.project)))
    }
    if(scope==='all')sources.push(board.tools.filter(x=>(!project?.length||(x.tool==='plan'||isQuery(x.tool,x.operation))&&projectMatch(project,x.workSpace))&&matches(query,x.id,x.tool,x.operation,x.title)))
    let all=sources.flat().filter(x=>!target||x.id===target)
    if(index){
      if(!target && !query && scope==='all' && !localOnly)void index.update(all).catch(()=>record('workspaceClassificationFailed'))
      all=all.map(index.decorate).filter(x=>projectMatch(wanted,x.workSpace)||projectMatch(wanted,x.project))
    }
    return {...selectRows(all,state),unavailable}
  }
  async function overview({passive=false,browse=false}={}){
    const raw=await collect({scope:'all'},{paired:true,passive,browse})
    const board={...taskBoard(raw.items),unavailable:raw.unavailable}
    const tasks=selectRows(board.items.filter(x=>!x.readOnly))
    const sessions=selectRows(board.items.filter(x=>x.readOnly))
    const progress=agent.progress?.()
    const reliability=runtimeHealth(agent.snapshot?.()??[])
    const health=memory.health?.()
    if(health){
      const recent=agent.snapshot().filter(x=>x.at>Date.now()-86400000)
      for(const [tool,name] of [['feishu','飞书'],['folo','FOLO'],['mobile','手机操作'],['work','工作']]){
        const last=recent.filter(x=>x.tool===tool).sort((a,b)=>b.at-a.at)[0]
        if(last)health.push(name+' '+(last.status==='pending'?'等待恢复':last.status==='completed'?'已执行':last.status==='executing'?'执行中':'待核实'))
      }
      for(const n of memory.nodes?.status()??[]){
        const state=n.online===false?'设备离线':n.sync==='retrying'||n.directoryIssue?'目录同步异常，重试中':
          n.sync==='refreshing'?'正在同步':n.online?'已连接':'待检测'
        const locked=n.online&&n.screenLocked&&Date.now()-n.screenAt<45000
        const services=(n.unavailable??[]).map(x=>({codex:'Codex',claude:'Claude',herdr:'Herdr'})[x]??x)
        const issues=Object.entries(n.engines??{}).filter(([,v])=>!v.ready&&Date.now()-v.checkedAt<120000).map(([k])=>k)
        health.push(n.role+' '+state+(locked?' · 桌面已锁定':'')+(services.length?' · '+services.join('/')+' 暂不可用':'')+(issues.length?' · '+issues.join('/')+' 暂不可用':'')+(n.waiting?' · 等待 '+n.waiting:''))
      }
    }
    const triage={attention:0,archived:0,recovering:0,unknown:sessions.counts.unknown}
    for(const x of tasks.items){
      if(x.group==='attention')triage[currentTask(x)?'attention':'archived']++
      else if(x.group==='running'&&Number.isFinite(x.retryAt))triage.recovering++
    }
    const insights={phone:core?.phoneStatus?.(browse),triage,trend:browse?memory.trend?.():undefined,system:browse?memory.systemSummary?.():undefined,reliability,mobile:practice(phoneRows()),review:core?.reviewed?.(),progress,
      health:health&&'近 24 小时最后记录与当前连接\n'+health.join(' · ')}
    return {nodes:memory.nodes?.status(),insights,list:{...board,items:board.items.map(x=>({...card(x),current:currentTask(x)}))},tasks:{...tasks,items:tasks.items.map(card)},sessions:{...sessions,items:sessions.items.map(card)},unavailable:board.unavailable}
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
    const match=ledger.findLast(x=>taskIdentity(x)===id)
    const siblings=match?.goalId?ledger.filter(x=>x.goalId===match.goalId):[]
    const goal=siblings.length?{id:match.goalId,...goalProof(siblings),
      steps:siblings.map(({stepId,taskId,tool,status,acceptance,coverage,delivery,phase})=>({stepId,taskId,tool,status,acceptance,coverage,delivery,phase}))}:undefined
    return {task:card(current),...(goal?{goal}:{}),runs:runs||[],original:runs?.at(-1)?.original,...options}
  }
  return {collect,overview,detail}
}
