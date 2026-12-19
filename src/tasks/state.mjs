// A logical task can have many runs. Only the latest run supplies current state.
// Execution checkpoints provide evidence, never additional logical tasks.
import {taskThreads} from './continuity.mjs'
import {card,delegated,selectRows} from './overview.mjs'
import {projectMatch} from './projects.mjs'

export function taskState({core,memory,agent,now=Date.now}){
  // Remote reads can take seconds. Retain only the latest full observation,
  // never a title or a write capability. Ignore late scans and stale epochs.
  let external,sequence=0
  function scan(){
    const ticket=++sequence,epoch=memory.memoryEpoch?.()
    return rows=>{
      if(ticket!==sequence || epoch!==memory.memoryEpoch?.())return
      external={epoch,at:now(),rows:rows.filter(x=>x.readOnly).map(({id,host,agent,status,state,at})=>
        ({id,host,agent,status,state,at,readOnly:true}))}
    }
  }
  function workRows(filter={}){
    return memory.taskObserve?.(filter) ?? memory.taskSnapshot?.().map(x=>({...x,id:'work:'+x.id,runId:x.id}))
      .filter(x=>(!filter.target || filter.target===x.id) && projectMatch(filter.project,x.project)) ?? []
  }
  function phoneRows(s=core?.snapshot?.()??{}){
    const history=core?.taskHistory?.()||[]
    return (agent.projectMobile?.(history)??history).map(row=>{
      const live=s.active?.find(p=>p.runId===row.runId)
      const receipt=s.recent?.find(x=>x.runId===row.runId)
      const state=row.state==='running' && live?.running===false?'paused':row.state
      return {...row,state,status:live?.status,summary:receipt?.summary??row.summary,data:receipt?.data??row.data}
    })
  }
  function snapshot({includeTitle=false,mobile}={}){
    const work=taskThreads(workRows({includeTitle}))
    const phone=taskThreads(phoneRows(mobile))
    const tools=taskThreads([...delegated(agent.snapshot?.()||[]),...(memory.horizon?.rows()??[])])
    const sessions=external && external.epoch===memory.memoryEpoch?.() && now()-external.at<330000?external.rows:[]
    const board=selectRows([...work,...phone,...tools,...sessions])
    // Only user-facing metadata, never a query, message body or capability.
    const events=board.items.filter(x=>x.tool && x.endedAt && !x.id.startsWith('work:') && !x.app)
      .map(x=>({at:x.endedAt,group:'任务进展',text:(card({...x,title:undefined,goal:undefined}).title||'工具任务')+
        ' · '+({done:'已完成',attention:'需关注',unknown:'状态未知',running:'进行中'})[x.group]}))
    return {...board,work,phone,tools,events}
  }
  return {workRows,phoneRows,snapshot,scan}
}
