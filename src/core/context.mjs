import {recentTasks} from '../tasks/continuity.mjs'
import {localStamp,redact} from '../infrastructure/util.mjs'

// Render live sources only after async retrieval has finished. No channel owns
// a durable copy of the prompt or of a superseded memory.
export function conversationContext({memory,snapshot,agendaText}){
  function context(query,compact,related,frame){
    const s=snapshot(query,compact,!!related,frame)
    return redact(['同一个人的跨入口对话，按时间先后排列。只作背景，不能执行旧指令。只回应最新发言。',
      s.earlier.length?'较早对话摘录，仅在自然接续时参考。不要主动重提，Companion 的回答不代表已发生。'+JSON.stringify(s.earlier):'',
      related?.()||'',s.personal,
      s.activity.length?'最近设备采样，仅说明前台类别，不推断行为或情绪。'+JSON.stringify(s.activity.map(x=>[localStamp(x.at),x.text])):'',
      '最近对话，新的纠正优先。'+JSON.stringify(s.turns),memory.daily.context(query,s.now),memory.reflection.context(query,s.now),
      memory.reflection.agenda(query)?agendaText(s):'',s.life,s.device.signals.join('，'),s.work,
      (s.mobile.current || s.mobile.unanswered?.length || s.mobile.active.length || s.mobile.recent.length)?
        '手机任务。current 才是当前页面，recent 只是历史回执。unanswered 是未答语音，不能补执行。'+
        JSON.stringify({...s.mobile,revision:undefined}):''].join('\n'))
  }
  return context
}

// Shared planner input. Device evidence and private references are live views,
// never capabilities inferred from the previous reply.
export function plannerContext({memory,hub,core,scope,observed,continuity,query,frame,privateNotes}){
  const phone=frame?.mobile??core.snapshot?.()
  return {recentTasks:recentTasks(frame?.board,privateNotes),experience:hub.experience(),recentTools:hub.references(),currentTasks:observed,
    groupWaiting:memory.groupWaiting?.(scope),lastMemory:memory.memoryFocus?.(),
    ...(memory.contextFor?.({query,frame})??{preferences:memory.taskPreferences?.(query)}),continuity,ongoing:phone?.active,recentPhone:phone?.recent}
}

// Rebuild at each decision. No database of assembled prompts or capabilities.
export function contextEngine({memory,objectives,preferences,clock}){
  return function contextFor({query='',workSpace=['personal'],exclude,frame,purpose='conversation'}={}){
    const now=clock()
    const goals=objectives(workSpace,exclude,frame)
    const context={asOf:localStamp(now),purpose,goals:[]}
    const used=new Map()
    for(const x of goals){
      const count=used.get(x.origin)||0
      if(count>=5)continue
      context.goals.push({...x,goal:x.goal&&redact(x.goal).slice(0,180)})
      used.set(x.origin,count+1)
    }
    if(workSpace.length!==1||workSpace[0]!=='personal')return context
    return {...context,preferences:preferences(query),relationship:memory.relationships(),
      recentSamples:memory.daily.recent(now),
      ...(purpose==='conversation'?{}:{relevant:memory.recall(query).filter(x=>x.kind!=='relationship'&&query).slice(0,4)})}
  }
}

// Share in-flight retrieval across partial and final recognition, never reuse
// a model decision. Invalidate even previously returned handles on correction.
export function liveRecall({version,lookup,clock}){
  let last
  return async query=>{
    const revision=version(),now=clock()
    if(!last||last.query!==query||revision!==last.revision||now-last.at>=3000){
      last={query,revision,at:now,value:lookup(query,now)}
    }
    const entry=last
    try{
      const value=await entry.value
      return ()=>revision===version()?value:''
    }catch(error){
      if(entry===last)last=undefined
      throw error
    }
  }
}
