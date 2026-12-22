import {decideTurn} from './decision.mjs'
import {clip} from '../infrastructure/util.mjs'
import {executionTools,request,sharedTool,stepSchema,firstBatch} from '../tasks/contract.mjs'
import {reads,isQuery} from '../tasks/operations.mjs'

const {goal,workSpace,milestones,initialReads}=executionTools.find(t=>t.function.name==='plan').function.parameters.properties
const operations={...reads,work:['start'],mobile:['start']}
const steps=stepSchema(operations,{app:{type:'string'},search:{type:'string'}})
const planFields={goal,workSpace,milestones,initialReads,steps}

// Re-enter the normal planner at its validation boundary, never dispatch here.
function initialCalls(proposed,io){
  const batch=firstBatch(proposed,steps,operations)
  if(!batch.length||batch.length>1&&!io.runtime||
    batch.some(r=>io.textChannel&&!sharedTool(r.tool)||isQuery(r.tool,r.operation)&&!io.query))return
  return {tool_calls:batch.map(({tool,...args},i)=>({id:'step_'+i,type:'function',
    function:{name:tool,arguments:JSON.stringify(args)}}))}
}

function taskView({id,host,agent,status,tool,app,title,goal,state,progress,group}){
  const task={id,host,agent,tool,app,state:state??status,topic:clip(title||goal||'',70)}
  if(tool==='plan')task.progress=progress
  else if(group==='running'&&progress){
    const {phase,host,agent,steps,acceptance}=progress
    task.progress={phase,host,agent,acceptance,steps:steps&&{ok:steps.ok,failed:steps.failed,pending:steps.pending}}
  }
  return task
}
const priority=t=>t.lastObserved?3:t.group==='running'?2:t.state==='paused'?1:0
export function conversationAgent(options,planner,controls,identity){
  function view(state){
    const c=state.context??{}
    const {messages:history=[],...profile}=c.thread??{}
    const tasks=(c.currentTasks??[]).filter(t=>t.id&&(!t.readOnly||t.sessionControl))
      .sort((a,b)=>priority(b)-priority(a))
      .map(taskView)
    const background={...profile,checkFailures:c.checkFailures,nodes:c.nodes?.map(({checkedAt,lastSync,scanMs,...state})=>state),tasks:tasks.slice(0,10),draft:!!state.pending,
      listening:c.listening,quiet:c.quiet,vision:c.recentPhotoDescription,sharing:c.continuousVision}
    return {history,background}
  }
  async function foreground({utterance,...state},io){
    const c=state.context??{}
    const {history,background}=view(state)
    const deadline=AbortSignal.timeout(32000)
    const signal=io.signal?AbortSignal.any([io.signal,deadline]):deadline
    const packet={utterance,history,background,controls,identity,planFields,
      textChannel:!!io.textChannel,warmOnly:!!io.warmOnly,prefetch:await io.prefetch}
    signal.throwIfAborted()
    const result=await (options.requestTurn?options.requestTurn(packet,signal):decideTurn(packet,signal,options))
    signal.throwIfAborted()
    if(io.chatOnly&&!io.warmOnly){
      if(result?.intent||result?.execution||result?.executions||!result?.answer)
        return {answer:'任务服务暂时不可用，本轮没有执行操作，请恢复后再试。'}
      return {answer:result.answer}
    }
    if(io.warmOnly||!result?.intent)return result
    const {name,args}=result.intent
    const {topics}=background
    const {steps,...fields}=args
    const focus={name,...fields}
    if(name==='revise'&&!['update','redirect'].includes(args.operation))delete focus.goal
    if(name==='revise'&&args.operation==='redirect'&&!background.tasks.some(t=>t.id===args.target&&t.tool==='work'))return unclear()
    const prefetch=name==='delegate'&&!state.pending?initialCalls(steps,io):undefined
    if(name==='assign'){
      if(!args.workSpace.length)return unclear()
      return {execution:request({tool:'plan',operation:'start',...args,context:'',authorization:utterance})}
    }
    if(name==='revise'&&background.tasks.some(t=>t.id===args.target&&t.tool==='plan')){
      return {execution:request({tool:'plan',...args,context:'',authorization:utterance})}
    }
    if(name==='inspect')io.detachInspection?.()
    const {thread,expand,dialogue,previous,lastReply,recentQuestions,unheard,interruptedInput,...base}=c
    const context={...base,...expand?.(),focus}
    // Text and speech both pass exactly the same conversation to the planner.
    context.conversation=history
    if(name==='recall'&&topics?.length)context.topics=topics
    const proposal=await planner({utterance,...state,context},{...io,prefetch,focus,signal})
    const actions=proposal?.executions??(proposal?.execution?[proposal.execution]:[])
    if(!actions.length)return proposal
    if(name==='revise'){
      const [a]=actions
      if(actions.length!==1||a.operation!==args.operation||a.target!==args.target)return unclear()
    }else if(name!=='delegate'||actions.some(a=>['work','mobile','plan'].includes(a.tool)&&
      ['update','resume','pause','stop','redirect'].includes(a.operation)))return unclear()
    return proposal
  }
  // Speculative replies depend only on the visible conversation. Actions
  // still require an exact transcript and the full execution snapshot.
  foreground.replyKey=input=>JSON.stringify(view(input))
  foreground.prepare=(input,signal)=>foreground(input,{signal,warmOnly:true})
  return foreground
}

function unclear(){return {answer:'我没核实到要调整的任务，你指的是哪一件？'}}
