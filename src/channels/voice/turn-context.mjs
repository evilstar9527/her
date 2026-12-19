import {plannerContext} from '../../core/context.mjs'
import {containsSecret,MASK} from '../../infrastructure/util.mjs'

// Speculation is read only. A finalized utterance owns all dispatch decisions.
export function turnContext({plans,call,think,camera,dispatching,memory,hub,core,scope,unheard,jobs,record,agent,priorScreen}){
  function utteranceContext(t,background,frame,pageFresh){
    // Expiration is checked in pageState(). Sampling time alone is not
    // a page change. Discard it only from this transient model view.
    if(frame.mobile?.current){
      const current={...frame.mobile.current,at:undefined}
      frame={...frame,mobile:{...frame.mobile,current}}
    }
    return {
      active:[...plans.values()].filter(p=>!p.orphan && p.until>Date.now() && !p.selfCheck).map(p=>p.app),
      context:{previous:call.previous,lastReply:call.lastReply,listening:call.listening,quiet:call.quiet,...(think?{
        recentQuestions:call.recentQuestions,
        recentPhotoDescription:camera.recent(t.epoch),continuousVision:camera.observations(t.epoch),pendingRequests:dispatching.size,
        ...plannerContext({memory,hub,core,scope,privateNotes:memory.taskDialog,observed:frame.observed,frame,query:t.user,continuity:memory.voiceTurn?.(t.user,background,frame)}),
        persona:memory.voiceContext?.(true),interruptedInput:call.interruptedInput,unheard:unheard.map(row=>row.user),work:jobs.context()
      }:{recentPhone:core.snapshot?.().recent,groupWaiting:memory.groupWaiting?.(scope)}),
      phone:think?frame.mobile?.current:pageFresh?core.pageState?.():undefined,workResult:jobs.recent()}
    }
  }
  // Only explicit page reads need a live device round trip.
  function probePages(t){
    return t.pagesReady??=Promise.resolve(core.refreshPages?.()).then(
      ()=>{t.pageFresh=true},()=>record('pageRefreshError'))
  }
  // At most one DeepSeek request during a stable pause. No tools, speech,
  // or writes until the final transcript and the whole context match.
  async function anticipate(t,text){
    if(t.prepareAbort || typeof text!=='string' || text.length>400 || text.length<3 || containsSecret(text) || text.includes(MASK))return
    if(call.turn!==t || call.closed || t.started || call.muted || call.listening || call.quiet)return
    const abort=t.prepareAbort=new AbortController()
    const version=memory.memoryEpoch?.()
    try{
      const background=await preload(t,text)
      if(call.turn!==t || call.closed || t.started || abort.signal.aborted || version!==memory.memoryEpoch?.())return
      t.prepared=agent.prepare(text,{previous:priorScreen(),...utteranceContext({user:text,epoch:version},background,hub.capture(),false)},
        abort,()=>record('speechPrefetchHit'),record)
      record('speechPrefetch')
    }catch{record('speechPrefetchMiss')}
  }
  function preload(t,text){
    const version=memory.memoryEpoch?.()
    if(!think || !memory.related || !text || containsSecret(text) || text.includes(MASK))return
    if(t.retrieval?.text===text && version===t.retrieval.version)return t.retrieval.pending
    const start=Date.now()
    const pending=Promise.resolve().then(()=>memory.related(text)).then(value=>{
      record('lookup',Date.now()-start)
      return value
    }).catch(()=>{record('recallUnavailable')})
    t.retrieval={text,version,pending}
    return pending
  }
  return {anticipate,preload,utteranceContext,probePages}
}
