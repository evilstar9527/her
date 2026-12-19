import {trail,candidates,recovery} from './trails.mjs'
import {directory,collections} from './directory.mjs'
import {deviceSteps} from './experience.mjs'
import {config} from '../../infrastructure/config.mjs'
import {fork} from 'node:child_process'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {appKey} from './app-pages.mjs'
import {prepareScreen,stepHandler} from './screen.mjs'

const stopped=()=>({op:'stop',summary:'手机任务已中断，结果未核实。'})
const launch=()=>fork(new URL('./worker.mjs',import.meta.url),[],{
  env:Object.fromEntries(['PATH','HOME','TMPDIR','LANG','TZ','HER_HOME','HER_BRAIN','HER_OFFLINE',
    'DEEPSEEK_API_KEY',config.gate.bailian.env].filter(k=>process.env[k]!=null).map(k=>[k,process.env[k]])),
  execArgv:['--max-old-space-size=128'],stdio:['ignore','ignore','ignore','ipc']
})

// At most one outstanding step per page. Never replay an action on worker loss.
export function mobileRuntime(dir,{spawn=launch,practice=()=>undefined,choices=()=>[],metric=()=>{},onReplan=()=>{},onFailure=()=>{}}={}){
  const pages=new Map(),index=directory(dir)
  let guard
  function open(key,timeout,onTitle){
    let child
    try{child=spawn()}catch{
      queueMicrotask(()=>onFailure(key))
      return {close(){},post(){},request:async()=>null}
    }
    let pending,started,replanned=false,ended=false,acceptDirectory=false,hits=0,phoneHits=0
    const timer=setTimeout(()=>close(false,true),timeout)
    timer.unref()
    function close(verified=false,failed=false){
      if(ended)return
      ended=true
      clearTimeout(timer)
      pages.delete(key)
      page.select?.(null)
      page.trail?.finish(verified && (!page.search || page.inputStarted))
      pending?.(null)
      if(verified)for(let i=0;i<hits;i++)try{metric('hit',0)}catch{}
      if(verified)for(let i=0;i<phoneHits;i++)try{metric('deviceHit',0)}catch{}
      if(verified && child.connected){
        acceptDirectory=true
        post({op:'verified',id:key})
        const reap=setTimeout(()=>child.kill(),1500)
        reap.unref()
        child.once('exit',()=>clearTimeout(reap))
      }else child.kill()
      if(failed)onFailure(key)
    }
    function post(data){
      try{child.send(data,err=>{if(err)close(false,true)})}catch{close(false,true)}
    }
    child.on('error',()=>close(false,true))
    child.once('exit',()=>close(false,true))
    child.on('message',msg=>{
      // A single writer merges simultaneous app receipts and OCR candidates.
      if(acceptDirectory && Array.isArray(msg.confirmedEntries)){
        acceptDirectory=false
        index.note(page.app,msg.confirmedEntries,true)
        return
      }
      if(!ended && Object.hasOwn(msg,'routeIndex')){
        page.select?.(msg.routeIndex)
        return
      }
      if(ended || !pending)return
      if(msg.replanned===true && !replanned){
        replanned=true
        try{onReplan(key)}catch{}
      }
      page.learning=msg.learning
      if(msg.confirmed===true)hits++
      if(['tap','gesture','scroll','scrollBack','dismiss'].includes(msg.result?.op))try{metric('nav',0)}catch{}
      if(msg.title){onTitle?.(msg.title);return}
      if(['local','model','vision','replay'].includes(msg.source)){
        try{metric(msg.source,Date.now()-started)}catch{}
      }
      const resolve=pending
      pending=null
      resolve(msg.result)
    })
    const page={close,post,request(op,payload){
      if(pending || ended)return Promise.resolve(null)
      page.native=op==='step'?deviceSteps(page.plan,payload.nativePath):[]
      if(page.trail && op==='step'){
        const {from,results}=payload.trail||{}
        // The remote tap arrived at the first replay source, not the
        // final frame after the phone completed its own navigation.
        const first=Array.isArray(results) && results.find(r=>page.offered.has(r?.from))
        page.trail.see(first?.from??from,payload.skipped)
        if(Array.isArray(results))for(const r of results){
          if(!page.offered.delete(r?.from))continue
          page.trail.report(r.from,r.ok===true)
          if(r.ok===true && Number.isSafeInteger(r.ms) && r.ms>=0)page.native.push({cached:true,ms:r.ms,rejoined:r.rejoined===true})
        }
      }
      for(const row of page.native){
        if(row.cached)phoneHits++
        try{metric('device',row.ms)}catch{}
      }
      if(page.trail && op==='step'){
        const {trail,...rest}=payload
        payload={...rest,recovery:recovery(page.trail.edges,trail,payload.nodes)}
      }
      page.delta=page.trail?.drain()
      if(page.delta?.revoked)phoneHits=Math.max(0,phoneHits-page.delta.revoked)
      started=Date.now()
      return new Promise(resolve=>{pending=resolve;post({op,payload})})
    }}
    pages.set(key,page)
    return page
  }
  function cancel(id){
    if(id===undefined)for(const page of pages.values())page.close()
    else pages.get(id)?.close()
  }
  function start(plan,history=()=>[]){
    // Disable experience without disabling the supervisor's step budget or receipts.
    const durable=!!plan.objective && !!plan.semantic && !plan.diagnostic
    if(durable && plan.readOnly && plan.baseline)plan={...plan,diagnostic:true}
    const {command,timeout}=prepareScreen(plan)
    const app=appKey(plan.app)
    for(const page of pages.values())if(page.app===app)page.close()
    if([...pages.values()].filter(p=>p.app!==undefined).length>=6){
      queueMicrotask(()=>onFailure(command.id))
      return command
    }
    const {playerReady,afterVerified,onUnavailable,...payload}=plan
    const hints=command.baseline?[]:choices(app,plan.goal)
    const page=open(command.id,timeout+5000,playerReady)
    page.app=app
    if(plan.objective && !plan.diagnostic){
      if(!command.baseline)payload.practice=practice(plan.app)
      payload.familiar=index.list(app).filter(r=>r.kind!=='contact')
      if(command.browse && !plan.resume && !command.openOnly && !command.searchTerm){
        const records=durable?history():[]
        const options=durable?candidates(dir,app,plan,records):[]
        const scope={runId:command.id,...(plan.query?{search:true}:{})}
        if(plan.query && !plan.previous){
          // A successful browse in between two searches must not erase a
          // failed search. Offer another entry; the planner decides whether
          // this is a continuation or an independent request.
          const reads=records.filter(h=>h.app===app && h.endedAt && h.resumable &&
            h.endedAt>Date.now()-30*86400000 && (!h.trial || plan.trial))
          const prior=reads.find(h=>h.search!==false)
          if((prior?.learning?.causes?.length && prior.state!=='verified') || reads[0]?.search===false)
            options.push({fresh:true,description:{navigation:['从独立屏重新打开应用首页'],fresh:true,
              changedPurpose:reads[0]?.search===false,previousFailed:!!prior && prior.state!=='verified'}})
        }
        const folders=payload.familiar.filter(r=>r.kind==='collection' && !r.ambiguous)
        if(!plan.query && app==='哔哩哔哩' && folders.some(r=>r.name==='音乐'))
          options.push({folder:true,description:{navigation:['我的','收藏夹','音乐'],destination:'音乐'}})
        page.search=!!plan.query
        page.trail=trail(dir,app,scope)
        command.trail=[]
        page.offered=new Set()
        if(options.length){
          payload.routeGoals=options.map(o=>o.description)
          page.ready=new Promise(resolve=>{
            const timer=setTimeout(()=>page.select?.(null),4000)
            timer.unref()
            page.select=i=>{
              clearTimeout(timer)
              page.select=null
              const selected=Number.isInteger(i) && options[i]
              if(selected?.fresh)command.freshEntry=true
              else if(selected?.folder){
                command.musicFolders=true
                command.reuseFolder=true
                if(plan.freshMusic)command.freshMusic=true
                page.catalog=true
                Object.assign(page.plan,command)
                page.trail=undefined
                page.transferred=true
              }else if(selected){
                page.trail=trail(dir,app,{...scope,id:selected.id})
                command.trail=page.trail.edges
                page.offered=new Set(command.trail.map(e=>e.from))
                page.transferred=true
              }
              resolve()
            }
          })
        }
      }
      page.catalog=app==='哔哩哔哩' && command.musicFolders
    }
    page.durable=durable
    page.plan={...command,readOnly:command.browse}
    const hash=createHash('sha256').update(app).digest('hex').slice(0,24)
    page.post({op:'init',id:command.id,payload:{...payload,choices:hints},
      file:join(dir,'routes-'+hash+'.json'),legacy:join(dir,'app-routes.json')})
    return command
  }
  async function next(body){
    const page=pages.get(body.id)
    if(!page)return stopped()
    if(page.catalog && Array.isArray(body.nodes)){
      const entries=collections(body.nodes)
      if(entries.length)index.note(page.app,entries)
    }
    const result=await page.request('step',body)
    if(pages.get(body.id)!==page || !result)return page.durable && guard?{op:'pause'}:stopped()
    // Learn the navigation prefix only. Once the editor or results are
    // involved, subsequent taps belong to this particular query.
    if(page.plan?.readOnly && ['type','search'].includes(result.op))page.inputStarted=true
    if(page.trail && !page.inputStarted && result.op==='tap' && Number.isInteger(result.id)){
      const {from,handles}=body.trail||{}
      if(Array.isArray(handles) && handles.filter(k=>k===handles[result.id]).length===1)
        page.trail.choose(from,handles[result.id],body.nodes?.[result.id]?.label)
    }
    if(page.durable && guard){
      const report={...page.learning,...page.delta,...(result.inferenceUnavailable?{cause:'unavailable'}:{}),rejoined:page.native.some(n=>n.rejoined),transferred:page.transferred,native:page.native.length,cached:page.native.filter(n=>n.cached).length}
      if(!guard(body.id,result,report))return stopped()
      if(result.op==='reenter')return {op:'pause'}
    }
    return result
  }
  async function plan(goal,previous){
    cancel('planner')
    const page=open('planner',8500)
    try{return await page.request('plan',{goal,previous})}finally{page.close()}
  }
  return {index,navigationReady:id=>pages.get(id)?.ready,guard(fn){guard=fn},start,plan,cancel,next,handle:stepHandler(next),verified:id=>pages.get(id)?.close(true)}
}
