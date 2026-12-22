import {updateResults} from '../infrastructure/storage/state.mjs'
import {randomUUID,createHash} from 'node:crypto'
import {readText,writeFileAtomic} from '../infrastructure/util.mjs'

// Store opaque handles and provenance only. Never cache article/message bodies,
// model arguments, recipient names, or permission to write.
export function resultStore({file,epoch=()=>0,now=Date.now}={}){
  let rows=[],stats={}
  let volatile=false
  function refresh(){
    if(!file||volatile)return
    try{
      const db=JSON.parse(readText(file))
      if(Array.isArray(db.rows)){rows=db.rows;stats=db.stats||{}}
    }catch{}
  }
  refresh()
  function recent(){
    refresh()
    const current=epoch()
    rows=rows.filter(x=>x.epoch===current && x.at>now()-86400000)
    return rows
  }
  function references(){
    return recent().filter(x=>x.refs.length).slice(-4).reverse().map(({taskId,tool,operation,space,refs})=>({
      taskId,tool,operation,space,refs:refs.filter((x,i)=>i<12||x.kind==='cursor').map(({ref,kind})=>({ref,kind}))
    }))
  }
  function begin(r,adapterScore,reservedId){
    const at=now(),fence=epoch(),space=r.workSpace?.[0],refs=[],run=randomUUID()
    const signatureFor=limit=>createHash('sha256').update(JSON.stringify([r.operation,r.target,r.query,r.unread===true,limit])).digest('hex')
    let limit=r.limit??8
    let signature=signatureFor(limit)
    function resolve(ref,kind){
      const row=recent().findLast(x=>x.tool===r.tool && x.space===space && x.refs.some(a=>a.ref===ref && a.kind===kind))
      const hit=row?.refs.find(a=>a.ref===ref)
      if(!hit)throw Error('stale_ref')
      if(kind==='cursor'){
        // A cursor owns its original page size. All other query bindings
        // remain mandatory, including for cursors restored after restart.
        const size=hit.limit??limit
        if(!Number.isSafeInteger(size)||size<1||size>20||row.signature!==signatureFor(size))throw Error('stale_ref')
        limit=size
        signature=row.signature
      }
      parent=ref
      return hit
    }
    function bind(kind,id,extra={}){
      if(typeof id!=='string'||!id||id.length>2048)throw Error('invalid_result')
      const ref=kind+':'+randomUUID()
      refs.push({ref,kind,id,...extra,...(kind==='cursor'?{limit}:{})})
      return ref
    }
    let parent
    const attempts=[],delta={}
    let preferred
    async function choose(routes){
      let failure
      const evidence=Object.keys(routes).map(k=>[k,adapterScore?.(r,k)])
      const scores=new Map(evidence)
      const learned=evidence.some(([,score])=>score!=null)
      const score=k=>learned?(scores.get(k)??0.5):((stats[k]?.ok||0)+1)/((stats[k]?.total||0)+2)
      const ranked=Object.keys(routes).sort((a,b)=>score(b)-score(a))
      if(learned&&ranked.length>1&&score(ranked[0])>score(ranked[1]))preferred=ranked[0]
      for(const k of ranked){
        const stat=delta[k]??={ok:0,total:0}
        attempts.push(k)
        try{
          const result=await routes[k]()
          stat.ok++;stat.total++
          return result
        }catch(e){
          if(e.name==='AbortError'||e.name==='TimeoutError'||e.code==='LARK_AUTH'||e.code===3)throw e
          failure=e
          stat.total++
        }
      }
      throw failure??Error('unavailable')
    }
    function finish(value){
      if(!value || typeof value!=='object')return value
      const {id,runId=run,literal,pending,state,error,status,meta,data,...rest}=value
      const taskId=reservedId??value.taskId??id??(value.send||value.lookup?'mobile:':'tool:')+run
      const outcome=status??(error?'failed':rest.unavailable?.length?'partial':pending?'pending':rest.items||rest.changed?'completed':id?'accepted':rest.send||rest.lookup?'prepared':'unverified')
      const rpc=value.send?'messages.send':value.lookup?'contacts.search':undefined
      const info={taskId,runId,tool:rpc?'wechat':r.tool,operation:rpc??r.operation,workSpace:r.workSpace,status:outcome}
      const durationMs=now()-at
      if(epoch()===fence){
        const row={...info,epoch:fence,at,space,signature,refs:error?[]:refs,parent,attempts,durationMs,code:error?.code,source:meta?.source,observation:r.tool==='observe'?meta?.diagnostics:undefined}
        recent().push(row)
        rows=rows.slice(-100)
        for(const [key,d] of Object.entries(delta)){
          const s=stats[key]??={total:0,ok:0}
          s.ok+=d.ok
          s.total+=d.total
        }
        if(file)try{
          const saved=updateResults(file,row,delta,now()-86400000)
          if(saved){rows=saved.rows;stats=saved.stats}
          else writeFileAtomic(file,JSON.stringify({rows,stats}),0o600)
        }catch{
          volatile=true
          // Keep the current in-memory references usable without claiming persistence.
          info.volatile=true
        }
      }
      return {...value,...info,data:data??rest,state:state??null,error:error??null,
        meta:{at,durationMs,attempts,...meta,...(preferred?{adapterAdvice:preferred===attempts.at(-1)?'matched':'other'}:{}),...(meta?.cursor||r.cursor?{limit}:{})}}
    }
    return {bind,resolve,choose,finish,pageSize:cursor=>cursor?resolve(cursor,'cursor').limit??limit:limit}
  }
  return {begin,references}
}
