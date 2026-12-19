import {agentLoop} from './runtime.mjs'
import {planNext} from '../mind/horizon.mjs'
import {isQuery} from './operations.mjs'
import {localStamp} from '../infrastructure/util.mjs'

// An idle goal has no user delegation. Offer only public discovery, without
// granting the owner account or supplying the original private question.
export async function research({id,keywords,now,execute,valid,decide=planNext}){
  if(!keywords?.length||!valid())return []
  const workSpace=['personal']
  const tools=execute.tools(workSpace).filter(t=>t.function.name==='web')
  if(!tools.length)return []
  const original='围绕公开主题寻找可核实的新材料，已有资料足够时停止。不得获取私人数据。'
  const data={original,goal:keywords.join(' '),workSpace,now:localStamp(now),milestones:[],evidence:[]}
  const articles=new Map()
  // Bounded idle work. The model can stop immediately or follow the evidence.
  const signal=AbortSignal.timeout(25000)
  await agentLoop({signal,
    async next(){
      if(!valid()||data.evidence.length>=3)return {}
      const step=await decide(data,tools)
      const r=step.request
      if(!r||!valid()||!tools.some(t=>t.function.name===r.tool)||!isQuery(r.tool,r.operation))return {}
      return {request:r}
    },
    dispatch(r){
      if(r.workSpace.length!==1||r.workSpace[0]!=='personal'||!valid())throw Error('scope')
      return execute(r,{signal,parentGoal:id,autonomous:true,envelope:true})
    },
    accept(value,step,r){
      const added=[]
      if(!valid())return {}
      for(const x of value.data?.items??[]){
        if(!x.url||!x.host||!x.title||!x.summary||articles.has(x.url))continue
        articles.set(x.url,{source:x.source||x.host,host:x.host,title:x.title,summary:x.summary,
          url:x.url,category:x.category||value.meta?.source,published:x.published})
        added.push({title:x.title,summary:x.summary,host:x.host})
      }
      data.evidence.push({operation:r.operation,status:value.status,added})
      return {again:true}
    }
  })
  return valid()?[...articles.values()]:[]
}
