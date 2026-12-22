import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {access,constants} from 'node:fs/promises'
import {join} from 'node:path'
import {config} from '../infrastructure/config.mjs'
import {bailianKey,deepseekKey} from '../infrastructure/models/gateway.mjs'
import {getService} from '../infrastructure/secrets.mjs'
import {larkAuthStatus} from '../tools/feishu/feishu.mjs'
import {query} from '../tools/reading/folo.mjs'
import {log} from '../infrastructure/util.mjs'

const run=promisify(execFile)
const minute=60000
// No conversations, generated audio, prompts or user data in scheduled probes.
async function models(url,key,signal){
  if(!key)return false
  const r=await fetch(url,{headers:{Authorization:'Bearer '+key},redirect:'error',signal})
  if(!r.ok){await r.body?.cancel();return false}
  return Array.isArray((await r.json()).data)
}
export function checks(dir,memory){
  return {
    'DeepSeek 模型目录':async signal=>models('https://api.deepseek.com/models',await deepseekKey(),signal),
    '百炼模型目录':async signal=>models(config.gate.bailian.base+'/models',await bailianKey(),signal),
    '豆包连接与本地凭据':async signal=>{
      if(!await getService('her.doubao','api-key'))return false
      const r=await fetch('https://openspeech.bytedance.com/',{method:'HEAD',redirect:'manual',signal})
      return r.status<500
    },
    '语音转码':async signal=>{
      const {stdout}=await run(config.companion.voice.ffmpeg,['-v','error','-f','lavfi','-i','anullsrc=r=16000:cl=mono','-t','0.1','-f','opus','pipe:1'],{signal,timeout:5000,encoding:'buffer'})
      return stdout.length>0
    },
    '飞书主账号登录':async()=>(await larkAuthStatus()).ok,
    ...Object.fromEntries((config.feishu.extraAccounts??[]).map((a,i)=>['飞书附加账号 '+(i+1),async()=>(await larkAuthStatus(a.profile)).ok])),
    'FOLO 未读接口':async signal=>Number.isSafeInteger((await query(['unread','count'],signal)).count),
    '记忆版本与目录权限':async()=>{
      await access(join(dir,'../private'),constants.R_OK|constants.W_OK)
      return !!memory.contextRevision?.()
    }
  }
}

// Independent single-flight checks. A failed component never holds a turn or
// prevents its siblings from refreshing. No client activity needed for recovery.
export function monitor(probes,{now=Date.now,onChange=log,timeout=10000}={}){
  const state=new Map(),jobs=new Map()
  let timer,closed=false
  async function check(name,probe){
    const previous=state.get(name)
    const controller=new AbortController()
    jobs.set(name,controller)
    let deadline,ok=false
    try{
      ok=await Promise.race([Promise.resolve().then(()=>probe(controller.signal)),
        new Promise(resolve=>{deadline=setTimeout(()=>{resolve(false);controller.abort()},timeout)})])===true
    }catch{}finally{clearTimeout(deadline);jobs.delete(name)}
    if(closed)return
    const failures=ok?0:(previous?.failures??0)+1
    const interval=ok?60:Math.min(30,2**Math.min(5,failures-1))
    state.set(name,{ok,failures,next:now()+interval*minute})
    if(previous?.ok!==ok)onChange('能力检查',name,ok?'通过':'未通过')
  }
  async function tick(){
    if(closed)return
    const due=Object.entries(probes).filter(([k])=>!jobs.has(k)&&!(state.get(k)?.next>now()))
    await Promise.all(due.slice(0,Math.max(0,2-jobs.size)).map(([k,p])=>check(k,p)))
  }
  return {tick,start(){
    if(timer||closed)return
    timer=setInterval(()=>void tick().catch(()=>{}),5000).unref()
    void tick().catch(()=>{})
  },close(){
    closed=true;clearInterval(timer)
    for(const job of jobs.values())job.abort()
  },issues:()=>[...state].filter(([,v])=>!v.ok).map(([name])=>name),
  summary:()=>Object.keys(probes).map(name=>name+' '+(!state.has(name)?'待检测':state.get(name).ok?'通过':'重试中'))}
}
