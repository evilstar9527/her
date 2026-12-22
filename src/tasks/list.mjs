import {runtimeHealth} from './health.mjs'
import {boardSnapshot,readSnapshot,taskEvents,scheduledRuns,modelTraffic,contextTraffic,routeHistory} from '../infrastructure/storage/state.mjs'
import {planRows} from './horizon.mjs'
import {growth} from './growth.mjs'
import {goalStatus,digest} from './goals.mjs'
import {mobileCheckpoint} from './recovery.mjs'
import {latest,phase,delegated} from './overview.mjs'
import {projectMobile} from './store.mjs'
import {phoneState,runtimeRows} from './lifecycle.mjs'
import {expireRuns,reliability} from './runtime.mjs'
import {join} from 'node:path'
import {writeFileAtomic} from '../infrastructure/util.mjs'
import {STATE_DIR} from '../infrastructure/config.mjs'
import {workRecord,mobileStats} from './history.mjs'
import {projectMatch,workScopes} from './projects.mjs'
import {workspaceService} from './workspaces.mjs'
import {sessions} from './sessions.mjs'

// Snapshot of daemon checkpoints. Never reconstruct or replay a command.
export async function listTasks(args,root=STATE_DIR){
  const project=[]
  let target,review,external=false,tools=false,runtime=false,statsOnly=false
  for(let i=0;i<args.length;i++){
    if(args[i]==='--review'){
      review=args[++i]
      if(!['correct','wrong','duplicate'].includes(review))throw Error('需要 correct / wrong / duplicate')
      statsOnly=true
    }else if(args[i]==='--runtime')runtime=true
    else if(args[i]==='--stats')statsOnly=true
    else if(args[i]==='--tools')tools=true
    else if(args[i]==='--sessions')external=true
    else if(args[i]==='--scope' && args[i+1])project.push(...workScopes(args[++i]))
    else if(args[i]==='--project' && args[i+1])project.push(args[++i])
    else if(!target && !args[i].startsWith('-'))target=args[i]
    else throw Error('her tasks [ID] [--scope alpha|studio|personal] [--sessions] [--tools] [--runtime] [--stats] [--review correct|wrong|duplicate]')
  }
  const docs=tools&&!runtime&&!statsOnly?readSnapshot(root,['private/tool-results.json']):boardSnapshot(root,
    ['voice/continuity.json',
      ...(runtime||statsOnly?['private/runtime-reviews.json']:['chat/state.json','private/plans.json'])])
  const fence=docs['private/memory.json']?.fence
  const records=runtimeRows(docs['private/runtime.json']??[],fence,Date.now())
  function phoneRows(ledger=records){
    const raw=docs['voice/continuity.json']??{}
    const {history=[]}=mobileCheckpoint(raw,fence)
    const jobs=new Map((Array.isArray(raw?.pending)?raw.pending:[]).filter(p=>p.job).map(p=>[p.id,p]))
    const now=Date.now()
    return projectMobile(history,ledger).map(({goal,...row})=>({...row,state:phoneState(row,jobs.get(row.runId),now)}))
  }
  if(runtime||statsOnly){
    const rows=[...records,...expireRuns(scheduledRuns(root),Date.now())]
    const feedbackFile=join(root,'private/runtime-reviews.json')
    const reviews=docs['private/runtime-reviews.json']??{}
    const window=rows.filter(x=>x.at>Date.now()-30*86400000)
    const matched=new Set(window.filter(x=>
      (!target||[x.goalId,x.taskId,String(x.runId)].includes(target)) &&
      (!project.length||projectMatch(project,x.workSpace))).map(x=>x.goalId))
    const parents=new Set(window.filter(x=>x.tool==='plan'&&x.taskId&&matched.has(x.goalId)).map(x=>digest(x.taskId)))
    const items=window.filter(x=>matched.has(x.goalId)||parents.has(x.parentGoal))
    if(review){
      if(!target||!items.some(x=>x.goalId===target && x.tool!=='life'))throw Error('需要准确的 goalId')
      reviews[target]=review
      const archive=routeHistory(join(root,'private/runtime.json'),fence,Date.now())
      const known=new Set([...rows,...archive].map(x=>x.goalId))
      writeFileAtomic(feedbackFile,JSON.stringify(Object.fromEntries(Object.entries(reviews).filter(([id])=>known.has(id)))),0o600)
    }
    const mobile=mobileStats(phoneRows(rows).reverse().filter(r=>!project.length &&
      (!target || target===r.id || target===r.runId)))
    return {health:runtimeHealth(items,Date.now(),reviews),contextUsage:contextTraffic(root),stats:reliability(items,reviews),growth:growth(items,reviews),mobile,...(runtime?{
      modelTraffic:modelTraffic(root),
      events:taskEvents(root,new Set([...parents,...items.map(x=>x.goalId)]),fence),
      goals:Object.entries(Object.groupBy(items.filter(x=>x.tool!=='life'),x=>x.goalId)).slice(-100).reverse()
        .map(([goalId,steps])=>({goalId,status:goalStatus(steps),steps:steps.length})),
      items:items.reverse().slice(0,100)}:{})}
  }
  if(tools){
    const {rows=[],stats={}}=docs['private/tool-results.json']??{}
    const items=rows.filter(x=>x.at>Date.now()-86400000 && (!target||target===x.taskId||target===String(x.runId)) &&
      (!project.length||projectMatch(project,x.workSpace))).reverse().map(({signature,epoch,refs,...row})=>({
        ...row,refs:refs.map(({ref,kind})=>({ref,kind}))
      }))
    return {items,stats}
  }
  const index=workspaceService({file:join(root,'voice/workspaces.json'),epoch:()=>fence})
  const matches=x=>projectMatch(project,x.workSpace)||projectMatch(project,x.project)
  const state=docs['chat/state.json']??{}
  const work=(state.personalWork?.jobs||[]).map(x=>({...workRecord(x),route:state.threads?.[x.mid]?.route}))
  const mobile=phoneRows()
  const all=[...work,...mobile,...delegated(records),...planRows(docs['private/plans.json']??{},fence)]
  const items=(target?all:latest(all)).map(x=>({...x,group:phase(x)})).map(index.decorate).filter(x=>(!target||target===x.id||target===String(x.runId)) && matches(x))
    .sort((a,b)=>b.at-a.at).slice(0,target?500:50)
  if(!external)return {items}
  const result=await sessions({target,evidence:index.evidence})
  return {items:[...items,...result.items.map(index.decorate).filter(matches)],unavailable:result.unavailable}
}
