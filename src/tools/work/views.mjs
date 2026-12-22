import {workRecord} from '../../tasks/history.mjs'
import {projectMatch} from '../../tasks/projects.mjs'
import {matches} from '../../tasks/sessions.mjs'

// Keep summaries separate from paired-only bodies and native session handles.
export function workViews({d,db,enabled,reconcile,tasks,active,runner,taskId,describe,label,stepCounts,detailText}){
  function snapshot() {
    if (!enabled) return []
    reconcile()
    return tasks().filter((x,i)=>i<8||active(x)).map(x=>({id:x.id,endedAt:x.endedAt,...(x.project?.length?{project:x.project}:{}),state:x.state,status:describe(x),active:active(x)}))
  }
  // Search original task details here, return only the private-channel status.
  function observe({query,target,project,includeTitle=false}={}){
    if(!enabled)return []
    reconcile()
    return tasks().flatMap(x=>{
      const record=workRecord(x),id=record.id
      if(target && target!==id || !projectMatch(project,x.project))return []
      const cur=runner(x),thread=d.thread(x.mid)
      const text=cur?.job.text || d.queue.find(j=>taskId(j)===x.id)?.text ||
        thread?.routeTurns?.findLast(t=>t.kind==='user')?.text
      if(!matches(query,id,x.label,text,thread?.title,describe(x),cur?.route,...record.workSpace,...(x.project||[])))return []
      const route=cur?.route||x.route||thread?.route
      const progress={phase:cur?.info?.phase||x.state,elapsedMs:Math.max(0,(x.endedAt??d.now())-(cur?.startedAt??x.at)),
        host:cur?.host||thread?.device||thread?.sessionTarget?.device||(route==='ubuntu'?'Ubuntu':route==='codex'?'Mac':undefined),
        agent:route==='ubuntu'?'Claude':route==='codex'?'Codex':undefined,
        steps:stepCounts(cur?.steps)??x.stepCounts,acceptance:x.acceptance,delivery:x.delivery,messageId:x.messageId,exitCode:x.exitCode}
      const sessionName=thread?.title&&!/^工作 #\d+$/.test(thread.title)?label(thread.title):undefined
      const title=includeTitle && x.tool!=='feishu' && x.state!=='draft' ? sessionName||x.label||label(thread?.routeTurns?.find(t=>t.kind==='user')?.text)||label(thread?.title)||label(text) : undefined
      return [{...record,...(title?{title}:{}),mirror:x.mirror,route,progress,active:active(x),status:describe(x)}]
    })
  }
  // Paired Android only. Never add bodies to observe(), voice context or cards.
  function detail(target){
    if(!enabled)return []
    reconcile()
    return tasks().filter(x=>workRecord(x).id===target).map(x=>{
      const cur=runner(x),thread=d.thread(x.mid)
      const queued=d.queue.find(j=>taskId(j)===x.id)
      // Old route turns have no run ID. Only associate exact completion times.
      const turns=(thread?.routeTurns||[]).filter(t=>{
        const ts=Date.parse(t.ts)
        return x.endedAt && ts>=x.at && ts<=x.endedAt && x.endedAt-ts<1000 &&
          !db.jobs.some(other=>other!==x && other.mid===x.mid && other.endedAt && Math.abs(other.endedAt-ts)<1000)
      })
      const goal=x.tool==='feishu'?undefined:x.goal||x.held?.text||cur?.job.text||queued?.text||x.text||
        turns.filter(t=>t.kind==='user').map(t=>t.text).join('\n')
      const result=x.result||turns.find(t=>t.kind==='final')?.text
      const original=x.original||(!x.root && x.direct && turns[0]?.kind==='user' && thread?.routeTurns?.[0]===turns[0]?detailText(turns[0].text):undefined)
      return {runId:x.id,original,at:x.at,startedAt:x.startedAt,endedAt:x.endedAt,
        state:x.state,status:describe(x),goal:detailText(goal),result:detailText(result),
        trail:cur?.taskTrail||x.trail,reviewReason:x.reviewReason,acceptance:x.acceptance,mirror:x.mirror,delivery:x.delivery}
    })
  }
  function sessionSource(target){
    if(!enabled)return
    const x=tasks().find(j=>workRecord(j).id===target)
    if(!x || x.tool==='feishu')return
    const cur=runner(x),thread=d.thread(x.mid)
    const route=cur?.route||x.route||thread?.route
    const sid=cur?.info?.codexThreadId||cur?.info?.sessionId||thread?.sessionId
    if(sid)return {device:thread?.device,kind:route==='codex'?'codex':'claude',remote:route==='ubuntu',sid}
  }
  return {snapshot,observe,detail,sessionSource}
}
