// One recovery probe per model. Never turn cancellations into provider outages.
export function circuit({now=Date.now,threshold=3,cooldown=15000}={}){
  const states=new Map()
  return async function guard(key,run){
    const state=states.get(key)??{failures:0}
    if(state.probing||state.until>now())throw Object.assign(Error('model cooling down'),{category:'cooldown',status:503})
    states.set(key,state)
    if(state.until)state.probing=true
    function settle(failed){
      if(states.get(key)!==state)return
      if(!failed){states.delete(key);return}
      if(++state.failures>=threshold)state.until=now()+cooldown
    }
    try{
      const res=await run()
      settle(res?.status>=500||res?.status===429)
      return res
    }catch(e){
      if(e.name!=='AbortError')settle(e.name==='TimeoutError'||e instanceof TypeError||e.status>=500)
      throw e
    }finally{state.probing=false}
  }
}
export const providerRequest=circuit()
