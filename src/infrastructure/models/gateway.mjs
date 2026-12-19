import {lanes} from './lanes.mjs'
import {execFile} from 'node:child_process'
import {tmpdir} from 'node:os'
import {askCodex} from './fallback.mjs'
import {config} from '../config.mjs'
import {deepseekKey,deepseekChat} from './deepseek.mjs'
import {bailianChat,bailianKey} from './bailian.mjs'
export {ask,askJSON,resolveClaude} from './llm.mjs'
export {judge,decisionAnswers,buildState,roundScores,bailianKey} from './bailian.mjs'
export {recognize,generate} from './bailian-audio.mjs'
export {askCodex} from './fallback.mjs'
export {deepseekKey}

// A route fixes both the credentials and the allowed service. Images from
// the camera never fall through to the mobile screen or dialogue provider.
const limits={planning:20000,camera:15000,workspace:35000,route:3000,review:5500,taskDialogue:15000}
export function infer(capability,body,{token,signal,request=fetch}={}){
  if(!Object.hasOwn(limits,capability))throw Error('unknown model capability')
  const deadline=AbortSignal.timeout(limits[capability])
  const combined=signal?AbortSignal.any([signal,deadline]):deadline
  combined.throwIfAborted()
  const model=config.companion.voiceModels[0]
  const run=()=>deepseekChat(request,token,combined,{...body,model})
  return ['planning','review','workspace'].includes(capability)?lanes.background(run,combined):run()
}

export async function recallRoute(body,signal){
  const key=await bailianKey()
  if(!key)throw Error('no voice answer key')
  return bailianChat({...body,model:'qwen3.5-flash',enable_thinking:false},
    {key,signal:AbortSignal.any([signal,AbortSignal.timeout(2600)])})
}

export function dialogueRoute({key=deepseekKey,request=fetch,astra=astraMessage,models=config.companion.voiceModels},signal){
  const deadline=AbortSignal.timeout(32000)
  const combined=signal?AbortSignal.any([signal,deadline]):deadline
  let token,usingAstra=false,remaining=8
  return {combined,budget:()=>remaining,generate(messages,available,warmOnly,background=false){
    const run=async()=>{
      let message
      for(const model of models){
        if(message || warmOnly && !model.startsWith('deepseek-'))break
        combined.throwIfAborted()
        if(usingAstra && model!=='gpt-6.3-astra')continue
        if(remaining--<=0)throw Error('dialogue model budget exhausted')
        try{
          if(model==='gpt-6.3-astra'){
            usingAstra=true
            message=await astra({model,messages,tools:available,signal:combined})
            break
          }
          token??=await key()
          if(!token)continue
          const r=await deepseekChat(request,token,AbortSignal.any([combined,AbortSignal.timeout(6500)]),{
            model,messages,tools:available,tool_choice:'required',max_tokens:1100,temperature:0.3
          })
          if(!r.ok){await r.body?.cancel();continue}
          const choice=(await r.json()).choices?.[0]
          if(!choice?.message || choice.finish_reason==='length')continue
          message=choice.message
          break
        }catch{combined.throwIfAborted()}
      }
      return message
    }
    return background?lanes.background(run,combined):lanes.foreground(run)
  }}
}

export async function mobileRoute(options,{key=deepseekKey,fallbackKey=bailianKey,request=fetch,settings=config.companion.mobile}={}){
    const visual=settings.model==='qwen3-vl-plus'
    const token=visual?null:await key()
    if(!visual && !token)throw Error('mobile model unavailable')
    const deadline=AbortSignal.timeout(settings.timeoutMs)
    const models=visual?[settings.model]:[...new Set([settings.model,settings.fallback].filter(Boolean))]
    for(const model of models){
      const signal=model===models[0] && models.length>1?
        AbortSignal.any([deadline,AbortSignal.timeout(Math.floor(settings.timeoutMs*0.7))]):deadline
      try{
        let response
        if(model.startsWith('deepseek-')){
          response=await deepseekChat(request,token,signal,{...options,model})
        }else{
          if(!(visual && model===settings.model) && (model!==settings.fallback || !model.startsWith('qwen')))break
          const backup=await fallbackKey()
          if(!backup)break
          response=await bailianChat({...options,model,enable_thinking:false},{key:backup,signal,fetchFn:request})
        }
        if(!response.ok){
          await response.body?.cancel()
          if([401,403].includes(response.status))break
          continue
        }
        const message=(await response.json()).choices[0].message
        const result=JSON.parse(message.content)
        if(result && typeof result==='object' && !Array.isArray(result))return result
      }catch{
        if(deadline.aborted)break
      }
    }
    throw Error('mobile decision unavailable')
}

// Codex only proposes a response. All tool requests pass through the same
// schema and permission checks as the primary model.
async function astraMessage({model,messages,tools,signal}){
  const output=await askCodex(JSON.stringify({messages,tools}),{
    cwd:tmpdir(),model:config.llm.big,cfg:{big:model,small:model,effort:'low'},
    system:'你是 AI 伙伴 的语音推理服务。按输入 messages 的角色和顺序回应，遵守其中的 system 设定。只输出一个 JSON 对象。普通对话用 {"answer":"自然的口语回答"}，工具请求用 {"tool":"工具名称","args":{}}。不执行工具，不声称执行成功。工具参数必须符合 tools 提供的 schema。不要输出代码块。',
    runFn:(bin,args,{input,cwd,env})=>new Promise((resolve,reject)=>{
      const child=execFile(bin,args,{cwd,env,signal},err=>err?reject(err):resolve())
      child.stdin.on('error',reject)
      child.stdin.end(input)
    })
  })
  const data=JSON.parse(output)
  if(typeof data.answer==='string' && !data.tool)return {content:data.answer}
  if(!data.tool || data.answer)throw Error('invalid Astra response')
  return {tool_calls:[{id:'call_'+messages.length,type:'function',function:{name:data.tool,arguments:JSON.stringify(data.args)}}]}
}
