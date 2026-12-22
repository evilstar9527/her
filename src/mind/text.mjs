import {plannerContext} from '../core/context.mjs'
// Private text reuses the task hub without creating a voice call. Channel-only
// features such as live audio controls and microphone confirmation stay out.
import {localStamp} from '../infrastructure/util.mjs'
export function taskText(hub,memory,core){
  return async function respond({key,user,source,history,recall,signal}){
    const revision=memory.taskRevision?.(),epoch=memory.memoryEpoch?.()
    let frame
    if(memory.workers?.services?.()?.execution!==null){
      try{frame=hub.capture()}catch(error){if(signal?.aborted)throw error}
    }
    if(!frame){
      const thread=memory.thread?.(user,{exclude:key,recall})
      const reply=await memory.voiceMind({utterance:user,now:localStamp(),context:{source,thread,currentTasks:[]}},
        {signal,textChannel:true,chatOnly:true})
      if(signal?.aborted||epoch!==memory.memoryEpoch?.())return {taskReply:'上下文已经变化，未执行。'}
      if(reply?.execution||reply?.executions||reply?.intent||!reply?.answer)return {taskReply:'任务服务暂时不可用，本轮没有执行操作。'}
      return reply.answer
    }
    const {observed}=frame
    const execute=hub.turn({key,utterance:user,revision,observed,signal,textChannel:true,scope:'private'})
    let inspected=false,businessRead=false
    const thread=memory.thread?.(user,{exclude:key,recall})
    const expand=()=>plannerContext({memory,hub,core,scope:'private',observed,frame,query:user,continuity:history})
    const input={utterance:user,now:localStamp(),context:{source,nodes:memory.nodes?.status(),
      ...(thread?{thread,expand,currentTasks:observed}:expand()),phone:core.pageState?.()}}
    const result=await memory.voiceMind(input,{signal,textChannel:true,runtime:execute.runtime,
      query:r=>{businessRead=true;return execute(r)},
      reminder:r=>{businessRead=true;return execute(r)},memory:r=>{businessRead=r.workSpace[0]!=='personal';return execute(r)},pages:()=>core.pageState?.(),
      observe:r=>{inspected=true;return execute(r)}})
    if(signal?.aborted || epoch!==memory.memoryEpoch?.())return {taskReply:'上下文已经变化，未执行。'}
    if(result.executions){
      const receipt=await execute.parallel(result.executions)
      return {taskReply:receipt.literal}
    }
    if(inspected)return {taskReply:result.answer||'没有可核实的任务状态。'}
    if(!result.execution)return businessRead?{taskReply:result.answer}:result.answer
    const task=result.execution
    const response=await execute(task,{previous:core.recent()})
    return {taskReply:response?.literal || (response?.pending?'已请求切换页面。':'未收到任务回执。')}
  }
}
