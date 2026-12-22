import {recordRequest,recordContext} from '../storage/state.mjs'
import {providerRequest} from './breaker.mjs'
import {lanes} from './lanes.mjs'

export async function measured(model,run,ok=()=>true){
  const at=performance.now()
  let success=false
  try{
    const result=await run()
    success=ok(result)
    return result
  }finally{recordRequest(model,success,performance.now()-at)}
}

export function deadline(ms,parent){
  const timeout=AbortSignal.timeout(ms)
  return parent?AbortSignal.any([parent,timeout]):timeout
}

// One budget per decision, including queue time, fallback and tool follow-ups.
// Only the caller's explicit provider list can be tried. Never replay a tool.
export function route({timeout,signal,attempts=1}){
  const combined=deadline(timeout,signal)
  function run(models,invoke,{background=false,softLimit,retry=true}={}){
    const execute=async()=>{
      for(const model of models){
        combined.throwIfAborted()
        if(!attempts)throw Error('model budget exhausted')
        attempts--
        const ms=softLimit?.(model)
        const current=ms?deadline(ms,combined):combined
        try{
          const value=await invoke(model,current)
          current.throwIfAborted()
          if(value!=null)return value
        }catch(e){
          combined.throwIfAborted()
          if(!retry||e.suspended)throw e
          if(e.status===401||e.status===403)break
        }
      }
    }
    return background?lanes.background(execute,combined):lanes.foreground(execute)
  }
  return {run,combined,budget:()=>attempts}
}

export async function modelRequest(url,body,{key,signal,fetchFn=globalThis.fetch,canonical=false}){
  if(!key)throw Error('missing model credentials')
  signal?.throwIfAborted()
  const send=()=>fetchFn(url,{
    method:'POST',redirect:'error',signal,
    headers:{[canonical?'Authorization':'authorization']:'Bearer '+key,'content-type':'application/json'},
    body:JSON.stringify(body)
  })
  const response=await measured(body.model,()=>process.env.HER_EDGE_DIR&&fetchFn===globalThis.fetch?
    providerRequest(new URL(url).origin+'/'+body.model,send):send(),r=>r?.ok)
  if(response?.ok&&typeof response.json==='function'&&Array.isArray(body.messages)){
    // Read usage on the consumer's existing JSON path. Never buffer a second
    // audio/image/stream response, or let telemetry affect a model decision.
    const parse=response.json.bind(response)
    try{
      response.json=async(...args)=>{
        const value=await parse(...args)
        if(value?.usage)recordContext(body.model,value.usage,body)
        return value
      }
    }catch{}
  }
  return response
}
