// Planning has no audio or transport dependencies. Once a read starts, the
// caller can detach its answer without granting it a second action.
export async function planTurn({think,agent,t,execute,core,pagesReady,page,observed,context}){
  const readStarted=think && Promise.withResolvers()
  let isolatedRead=false
  function detachInspection(){
    if(!isolatedRead){
      t.abort.signal.throwIfAborted()
      isolatedRead=true
      t.businessRead=true
      readStarted.resolve()
    }
  }
  function readInBackground(r){
    detachInspection()
    return execute(r)
  }
  const resolution=agent.resolve(t.user,{
    previous:page,signal:t.abort.signal,
    read:think && {
      runtime:execute.runtime,detachInspection,
      execute:(execution,adapter)=>({execution,adapter}),
      observe:async input=>{
        const result=await readInBackground(input)
        observed.push(...(result.items??result.data?.items??[]))
        return result.data??result
      },
      isolatedRead:()=>isolatedRead,
      query:readInBackground,
      reminder:r=>{t.businessRead=true;return execute(r)},
      memory:r=>{
        t.businessRead=r.workSpace[0]!=='personal'
        return execute(r)
      },
      pages:async()=>{
        await (typeof pagesReady==='function'?pagesReady():pagesReady)
        if(core.pageState?.()?.pages.some(p=>p.app==='微信' && p.page==='页面未核实'))await core.refreshPages(true)
        return {live:core.pageState?.(),history:core.snapshot()}
      }
    },
    ...context,preview:t.prepared
  })
  const selected=think ? await Promise.race([resolution,readStarted.promise]) : await resolution
  return {isolatedRead,selected,resolution}
}
