import {planNext,checkAction} from '../mind/horizon.mjs'
import {reviewWork} from '../mind/evaluator.mjs'

const methods=new Map([['decide',planNext],['authorize',checkAction],['review',reviewWork]])
methods.set('summary',async(text,options)=>{
  const {cloudText}=await import('../infrastructure/models/gateway.mjs')
  if(!process.env.HER_EDGE_DIR)throw Error('gateway required')
  return cloudText(text,options)
})
methods.set('classify',async inputs=>(await import('./workspaces.mjs')).predict(inputs))
methods.set('reflect',async(text,options)=>{
  if(!process.env.HER_EDGE_DIR)throw Error('private worker unavailable')
  const {privateJSON}=await import('../infrastructure/models/gateway.mjs')
  const {config}=await import('../infrastructure/config.mjs')
  const total=Math.min(options.timeoutMs??80000,80000)
  const signal=AbortSignal.timeout(total)
  const ask=async(modelName,timeoutMs)=>{
    const value=await privateJSON(text,{...options,modelName,timeoutMs,signal})
    if(options.notes&&!Array.isArray(value?.notes)||options.entries&&!Array.isArray(value?.entries))throw new SyntaxError('invalid reflection')
    return value
  }
  const primary=config.companion.voiceModels[0]
  try{return await ask(primary,Math.ceil(total*0.65))}
  catch(e){
    if(signal.aborted||primary==='deepseek-v4-pro'||[400,401,403,429].includes(e.status)||e.message?.includes('credential'))throw e
    return ask('deepseek-v4-pro',total)
  }
})
process.once('disconnect',()=>process.exit())
methods.set('interpret',async(data,text)=>(await import('./dialog.mjs')).decide(data,text))
process.on('message',async({method,args,seq})=>{
  try{process.send({seq,value:await methods.get(method)(...args)})}
  catch(error){
    const category=error instanceof SyntaxError?'JSON':error.name==='TimeoutError'?'timeout':
      error.status?'provider':error.message?.includes('credential')?'credential':
      error instanceof TypeError?'network':'executor'
    process.send({seq,error:['reflect','summary'].includes(method)?'private inference failed':error.message||'decision failed',
      category,status:error.status})
  }
})
