import {planTurn} from '../../mind/planner.mjs'
import {containsSecret,MASK} from '../../infrastructure/util.mjs'

// Coordinate a single finalized utterance. Playback and task execution have distinct lifetimes.
export function conversationRuntime({call,compactSpeech,agent,discard,jobs,schedule,memory,syncEpoch,think,probePages,preload,record,
    priorScreen,hub,scope,core,utteranceContext,dispatchInBackground,literal,delegateTurn,
    silence,releasePlan,unheard,send,deviceTurn}){
  async function respond(t) {
    if (t.started || call.turn!==t || call.closed) return
    const phrase=compactSpeech(t.user)
    if (call.muted || !phrase || (!call.headset && phrase.length>=5 && (agent || !phrase.startsWith("确认执行")) && Date.now()<call.echoUntil && call.recentSpeech.includes(phrase))) {
      discard(t)
      jobs.consume('')
      call.turn=null
      schedule()
      return
    }
    t.abort=new AbortController()
    t.epoch=memory.memoryEpoch?.()
    t.started = true
    syncEpoch()
    t.thinking=!!think
    // A busy phone must not delay conversation. Only a screen read needs the probe.
    const pagesReady=think?()=>probePages(t):agent && probePages(t)
    // related() returns a version-checked lookup. Reuse within one turn only.
    const same=t.retrieval?.text===t.user && t.retrieval.version===t.epoch
    let background
    if(think){
      // An embedding outage must not block an otherwise usable conversation.
      let timeout
      try{
        background=await Promise.race([same?t.retrieval.pending:preload(t,t.user),
          new Promise(resolve=>{timeout=setTimeout(()=>{record('recallSlow');resolve()},65)})])
      }catch{record('recallUnavailable')}finally{clearTimeout(timeout)}
    }
    if(agent && !think)await pagesReady
    if(call.closed || call.turn!==t || t.abort.signal.aborted || t.epoch!==memory.memoryEpoch?.())return
    const page=priorScreen()
    const frame=think?hub.capture():{observed:[]}
    const {observed}=frame
    const execute=hub.turn({scope,key:t.key,utterance:t.user,previous:page,revision:t.taskRevision,observed,signal:t.abort.signal})
    const plan=agent?await planTurn({think,agent,t,execute,core,pagesReady,page,observed,
      context:utteranceContext(t,background,frame,t.pageFresh)}):{}
    let {selected}=plan
    const {isolatedRead,resolution}=plan
    if(isolatedRead){
      if(call.closed || call.turn!==t || t.abort.signal.aborted || t.epoch!==memory.memoryEpoch?.())return
      call.interruptedInput=undefined
      call.planning=null
      call.previous=containsSecret(t.user) || t.user.includes(MASK)?'':t.user.slice(-400)
      if(call.previous)call.recentQuestions=[...(call.recentQuestions||[]),call.previous].slice(-4)
      jobs.consume('')
      if(t.finalAt)record('intent',Date.now()-t.finalAt)
      // A late read may only produce a spoken answer, never a new command.
      selected=await dispatchInBackground(t,resolution.then(reply=>({
        literal:reply?.answer||'这次查询没能拿到结果。'
      })),'我查一下。')
      if(call.closed || call.turn!==t || t.abort.signal.aborted || t.epoch!==memory.memoryEpoch?.())return
      call.quiet=call.listening=false
      discard(t)
      return literal(t,selected)
    }
    if(call.closed || call.turn!==t || t.abort.signal.aborted || t.epoch!==memory.memoryEpoch?.() || agent && !selected)return
    t.thinking=false
    call.interruptedInput=undefined
    if(agent){
      call.previous=containsSecret(t.user) || t.user.includes(MASK)?'':t.user.slice(-400)
      if(selected.choice!=='confirm' && selected.execution?.tool!=='confirm')jobs.consume('')
      if(t.finalAt)record('intent',Date.now()-t.finalAt)
    }
    if(selected?.camera||selected?.execution||selected?.executions){
      const continuation=await delegateTurn(t,selected,execute)
      if(!continuation)return
      selected=continuation.selected
    }
    if(think && selected.answer){
      if(selected.unavailable && (call.listening || call.quiet))return silence()
      call.listening=call.quiet=false
      if(t.businessRead){
        t.privateAction=true
        discard(t)
        return literal(t,{literal:selected.answer})
      }
      t.chatting=t.dialogue=true
      const transcript=selected.transcript??t.user
      if(transcript!==t.user){
        record('spellingCorrected')
        call.previous=t.spokenUser=transcript
      }
      releasePlan()
      if(!selected.unavailable){
        memory.recordVoice?.(t.key,t.user,t.at)
        core.remember([...unheard,{key:t.key,user:t.user,at:t.at}])
      }
      if(call.duplex)send('response.cancel')
      return literal(t,{literal:selected.answer,played:()=>{
        if(!selected.unavailable)memory.saveVoice?.(t.key,t.user,selected.answer,t.at,undefined,t.spokenUser)
      }})
    }
    return deviceTurn(t,selected,phrase,page)
  }
  return respond
}
