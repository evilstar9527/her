import {join} from 'node:path'
import {STATE_DIR} from '../infrastructure/config.mjs'
import {stateText} from '../infrastructure/storage/state.mjs'
import {horizon} from '../tasks/horizon.mjs'
import {sameEpoch} from '../tasks/lifecycle.mjs'
import {safeRead} from '../tasks/evidence.mjs'
import {digest} from '../tasks/goals.mjs'
import {request} from '../infrastructure/wire.mjs'

const file=join(STATE_DIR,'private/plans.json')
const read=()=>JSON.parse(stateText(file)??'{"rows":[]}')
// The entry pulls only effects that require its live account, UI or approval.
// A lost acknowledgement is reconciled from the ledger, never re-issued.
export function planBridge({agent,epoch,execute,workDetail,attach,inbox}){
  const refs=new Map()
  const controller=new AbortController()
  let running,timer,closed=false,retry=0
  function plan(id){return read().rows.find(p=>p.id===id&&sameEpoch(p,epoch()))}
  async function handle({id,key,version},fence){
    const p=plan(id)
    const valid=()=>!closed&&fence===epoch()&&p.child.expires>Date.now()&&plan(id)?.version===version
    if(!p?.child?.claimed||p.child.key!==key||p.state!=='running'||p.child.expires<=Date.now()||!valid())return
    if(agent.snapshot().some(x=>x.goalId===digest(key)))return
    if(!refs.has(id)){
      if(refs.size>=128)refs.delete(refs.keys().next().value)
      refs.set(id,{})
    }
    const env={key,routeOptions:p.child.routeOptions,parentGoal:id,utterance:[p.original,...p.amendments].join('\n'),
      envelope:true,longPlan:true,valid}
    if(!valid())return
    const result=await execute.resume(p.child.request,env,refs.get(id))
    if(valid())await request('execution','received',[fence,id,key,version,safeRead(result)],{ms:3500})
  }
  async function poll(){
    if(closed)return
    try{
      const fence=epoch()
      const job=await request('execution','claim',[fence,inbox?.()===true],{ms:25000,signal:controller.signal})
      retry=0
      if(job&&!closed){
        running=handle(job,fence)
        await running
      }
    }catch{retry=Math.min(10000,retry?retry*2:500)}
    finally{
      running=null
      if(!closed)timer=setTimeout(poll,retry||50).unref()
    }
  }
  let projection,raw
  function view(){
    const text=stateText(file)
    if(!projection||raw!==text){
      projection?.close()
      projection=horizon({file,agent,epoch,execute,workDetail,workers:{},viewOnly:true})
      raw=text
    }
    return projection
  }
  return {start(){
      if(timer||closed)return
      attach?.(true)
      timer=setTimeout(poll,0).unref()
    },rows:()=>view().rows(),detail:id=>view().detail(id),
    command:(r,{key,utterance,observed})=>request('execution','command',[epoch(),r,{key,utterance,observed}],{ms:8000}),
    change:(...args)=>request('execution','change',[epoch(),...args],{ms:8000}),
    inflight:()=>running,close(){closed=true;attach?.(false);clearTimeout(timer);controller.abort();projection?.close()}}
}
