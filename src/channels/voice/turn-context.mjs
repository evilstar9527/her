import {alternatives} from './vocabulary.mjs'
import {plannerContext} from '../../core/context.mjs'
import {containsSecret,MASK} from '../../infrastructure/util.mjs'

// Speculation is read only. A finalized utterance owns all dispatch decisions.
export function turnContext({directory,plans,call,think,camera,dispatching,memory,hub,core,scope,unheard,jobs,record,agent,priorScreen}){
  function utteranceContext(t,background,frame,pageFresh){
    // Expiration is checked in pageState(). Sampling time alone is not
    // a page change. Discard it only from this transient model view.
    if(frame.mobile?.current){
      const current={...frame.mobile.current,at:undefined}
      frame={...frame,mobile:{...frame.mobile,current}}
    }
    const conversation=think&&memory.thread?.(t.user,{
      recall:background,interrupted:call.interruptedInput,unheard
    })
    if(conversation){
      try{
        const terms=memory.voiceVocabulary?.()
        const hints=alternatives(t.user,{...terms,messages:conversation.messages,names:directory?.verifiedNames?.()})
        if(hints.length)conversation.spellings=hints
      }catch{record('vocabularyUnavailable')}
    }
    const expand=()=>plannerContext({memory,hub,core,scope,privateNotes:memory.taskDialog,observed:frame.observed,
      frame,query:t.user,continuity:conversation?undefined:memory.voiceTurn?.(t.user,background,frame)})
    return {
      active:[...plans.values()].filter(p=>!p.orphan && p.until>Date.now() && !p.selfCheck).map(p=>p.app),
      context:{previous:call.previous,lastReply:call.lastReply,listening:call.listening,quiet:call.quiet,...(think?{
        nodes:memory.nodes?.status(),checkFailures:memory.capabilities?.issues(),recentQuestions:call.recentQuestions,dialogue:call.dialogue?.map(x=>({...x})),
        recentPhotoDescription:camera.recent(t.epoch),continuousVision:camera.observations(t.epoch),pendingRequests:dispatching.size,
        ...(conversation?{thread:conversation,expand,currentTasks:frame.observed}:expand()),
        persona:conversation?.persona??memory.voiceContext?.(true),interruptedInput:call.interruptedInput,unheard:unheard.map(row=>row.user),work:jobs.context()
      }:{recentPhone:core.snapshot?.().recent,groupWaiting:memory.groupWaiting?.(scope)}),
      phone:think?frame.mobile?.current:pageFresh?core.pageState?.():undefined,workResult:jobs.recent()}
    }
  }
  // Only explicit page reads need a live device round trip.
  function probePages(t){
    return t.pagesReady??=Promise.resolve(core.refreshPages?.()).then(
      ()=>{t.pageFresh=true},()=>record('pageRefreshError'))
  }
  // Refresh a stale draft when a later pause stabilizes a longer utterance.
  // Never release speech or a tool call on partial recognition.
  async function anticipate(t,text){
    if(typeof text!=='string' || text.length>400 || text.length<2 || containsSecret(text) || text.includes(MASK))return
    if(call.turn!==t || call.closed || t.started || call.muted || call.listening || call.quiet)return
    // Avoid spending the draft budget on the opening syllables of long turns.
    if(memory.thread && Date.now()-t.at<550)return
    if(t.prepareAbort){
      if(!memory.thread||t.prepares>=4||t.preparedText===text||Date.now()-t.prefetchAt<300*t.prepares)return
      if(t.preparedText.replace(/[。！？!?]+$/u,'')===text.replace(/[。！？!?]+$/u,''))return
      t.prepareAbort.abort()
      t.prepared=undefined
      record('speechPrefetchRefresh')
    }
    t.prepares=(t.prepares??0)+1
    t.preparedText=text
    t.prefetchAt=Date.now()
    const abort=t.prepareAbort=new AbortController()
    const version=memory.memoryEpoch?.()
    try{
      // Late retrieval remains available to the final turn. A speculative
      // answer is reusable only after the final context comparison.
      let timer,background
      try{
        background=await Promise.race([preload(t,text),new Promise(resolve=>{timer=setTimeout(resolve,35)})])
      }finally{clearTimeout(timer)}
      if(call.turn!==t || call.closed || t.started || abort.signal.aborted || version!==memory.memoryEpoch?.())return
      t.prepared=agent.prepare(text,{previous:priorScreen(),...utteranceContext({user:text,epoch:version},background,hub.capture(),false)},
        abort,()=>{record('speechPrefetchHit');record('speechLead',t.finalAt-t.prefetchAt)},record)
      record('speechPrefetch')
    }catch{record('speechPrefetchMiss')}
  }
  function preload(t,text){
    const version=memory.memoryEpoch?.()
    if(!think || !memory.related || !text || containsSecret(text) || text.includes(MASK))return
    const key=text.trim().replace(/[。！？!?]+$/u,'').replace(/(?<=\p{Script=Han})[ \t]+(?=\p{Script=Han})/gu,'')
    if(t.retrieval?.key===key && version===t.retrieval.version)return t.retrieval.pending
    const start=Date.now()
    const pending=Promise.resolve().then(()=>memory.related(text)).then(value=>{
      record('lookup',Date.now()-start)
      return value
    }).catch(()=>{record('recallUnavailable')})
    t.retrieval={text,key,version,pending}
    return pending
  }
  return {anticipate,preload,utteranceContext,probePages}
}
