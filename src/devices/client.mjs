import {readOptions,writeOptions} from '../infrastructure/phone-budget.mjs'
import {request} from '../infrastructure/wire.mjs'
import {failedDelivery} from '../shared/delivery.mjs'

export function deviceClient(pool,{epoch=()=>0,work,phone,call=request}){
  const rpc=(name,args=[],opts={})=>call('devices',name,args,{ms:2000,...opts})
  let rows=[],seen=0,refreshing,cache,trend,trendAt=0,polling
  let recovery=0
  function update(){
    return refreshing??=rpc('deviceStatus',phone?[phone()]:[]).then(data=>{
      if(rows.length&&data.some(n=>{
        const old=rows.find(p=>p.role===n.role)
        return old&&n.online&&(n.capabilities?.agent??n.agent?.ready)&&(!old.online||!(old.capabilities?.agent??old.agent?.ready)||old.agent.reconnects!==n.agent.reconnects)
      }))recovery++
      rows=data;seen=Date.now()
    })
      .catch(()=>{seen=0}).finally(()=>{refreshing=null})
  }
  const timer=setInterval(update,5000).unref()
  void update()
  function status(){
    const fresh=Date.now()-seen<11000
    return pool.status().map(x=>{
      const remote=rows.find(y=>y.role===x.role)
      const {role,transport,sessions,active,waiting,routes}=x
      const local={role,transport,sessions,active,waiting,routes}
      return fresh&&remote?{...local,...remote}:{...local,sync:'unknown'}
    })
  }
  const source=id=>id.startsWith('work:')?work?.(id):undefined
  async function invoke(op,args,opts){
    const fence=epoch()??0
    const result=await rpc('directory',[fence,op,args],opts)
    if((epoch()??0)!==fence)throw Error('stale')
    return result
  }
  const unavailable=()=>status().filter(n=>n.sessions).map(n=>n.role)
  return {status,phoneChanged(){
      if(refreshing)void refreshing.then(update)
      else void update()
    },recovery:()=>recovery,close:()=>clearInterval(timer),
    trend(){
      if(!polling&&Date.now()-trendAt>15000){
        polling=rpc('deviceTrend').then(value=>{trend=value;trendAt=Date.now()}).catch(()=>{}).finally(()=>{polling=null})
      }
      return Date.now()-trendAt<60000?trend:undefined
    },
    snapshot:async()=>{
      try{
        const {devices,...report}=await rpc('deviceReport')
        rows=devices;seen=Date.now()
        return report
      }catch{seen=0;return {links:{},disconnected:true}}
    },
    probe:async role=>{const ok=await rpc('deviceProbe',[role]);void update();return ok},
    display:live=>{void rpc('displayMetric',[live]).catch(()=>{})},
    async discover(opts={}){
      const browse=opts.browse&&!opts.query&&!opts.target&&opts.paired&&!opts.project?.length
      const fence=epoch()
      try{
        const data=await invoke('discover',[opts],readOptions(browse?2500:60000))
        if(browse)cache={at:Date.now(),fence,items:data.items}
        if(browse&&status().some(n=>n.sync==='stale'||n.sync==='unknown'))void update()
        return data
      }catch{
        const saved=browse&&cache&&cache.fence===epoch()&&Date.now()-cache.at<86400000
        const items=saved?cache.items.map(x=>({...x,stale:true,status:'unknown',syncedAt:x.syncedAt??cache.at})):[]
        return {items,unavailable:unavailable()}
      }
    },
    activate:(id,binding)=>invoke('activate',[id,binding],{ms:11000}),
    queueCheck:(id,key,cancel,background=false)=>invoke('queueCheck',[id,key,cancel,background],{ms:12000}),
    async receipts(id,keys){
      if(!status().some(n=>(n.capabilities?.agent??n.agent?.ready)))return []
      return invoke('receipts',[id,keys],{ms:2500}).catch(()=>[])
    },
    async receipt(id,key){
      if(!status().some(n=>(n.capabilities?.agent??n.agent?.ready)))return
      return invoke('receipt',[id,key],{ms:1500}).catch(()=>undefined)
    },
    async page(id,before,background=false){
      try{return await invoke('page',[id,before,source(id),background],background?{ms:6500}:readOptions(105000))}
      catch{return {unavailable:true,events:[],controls:[]}}
    },
    watch:(id,after,event,signal)=>invoke('watch',[id,after,source(id)],{ms:3600000,event,signal}),
    async apply({task:{id},stream},action,text,key){
      try{
        const {binding,turn,busy,controls,events,screenLocked}=stream??{}
        return await invoke('apply',[{task:{id},stream:{binding,turn,busy,controls,screenLocked,events:events?.slice(-1).map(({uid})=>({uid}))}},action,text,key],writeOptions())
      }catch(e){
        const result=failedDelivery(e)
        return key?result:result.receipt
      }
    }}
}
