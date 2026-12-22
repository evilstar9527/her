import {EventEmitter} from 'node:events'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {STATE_DIR} from '../infrastructure/config.mjs'
import {quality} from '../infrastructure/observability/quality.mjs'
import {subscribe} from '../shared/subscription.mjs'
import {mobileRuntime} from '../tools/mobile/runtime.mjs'
import {appKey,mobileOpration} from '../tools/mobile/index.mjs'
import {companionCore} from '../core/mobile.mjs'
import {mobileResume} from './resume.mjs'

export function phoneExecutor({agent,epoch},dir=join(STATE_DIR,'voice')){
  const stats=quality(dir,'mobile-steps.json',500)
  const incarnation=randomUUID()
  let socket,listener,queued=false,sequence=0,closed=false,hints=[]
  const screen=mobileRuntime(dir,{practice:app=>core.practiceNote(app),choices:()=>hints,
    onReplan:id=>agent.replan(id),metric:stats.record,onFailure(id){
      if(!core.pause(id,'worker')&&core.plans.has(id)){
        core.send('screen:stop:'+id)
        core.event('screen-result:'+id+':操作进程中断，未核实结果，没有重复执行。')
      }
    }})
  const memory={agent,memoryEpoch:epoch,mobileChanged:update,metric:stats.record,
    observePhone:activity=>emit({activity}),workers:{mobileResume:(...args)=>mobileResume(args)}}
  const core=companionCore(memory,screen,join(dir,'continuity.json'))
  const mobile=mobileOpration(core,screen)
  core.attach(notice=>emit({notice}))
  function view(){
    const snapshot=core.snapshot()
    return {incarnation,sequence:++sequence,fence:epoch(),generation:core.generation,
      snapshot,notices:core.notices(),phone:core.phoneStatus(),recent:core.recent(),history:core.taskHistory(),review:core.reviewed(),
      plans:[...core.plans].filter(([,p])=>!p.forgotten).map(([id,p])=>[id,{
        app:p.app,taskId:p.taskId,goal:p.readOnly?p.goal:undefined,readOnly:p.readOnly,until:p.until,
        orphan:p.orphan,selfCheck:p.selfCheck,job:p.job&&{deadline:p.job.deadline,paused:p.job.paused}
      }])}
  }
  function emit(extra){if(listener&&!closed)listener.event({view:view(),...extra})}
  function update(){
    if(!queued&&!closed){
      queued=true
      setImmediate(()=>{queued=false;emit()})
    }
  }
  function drop(){
    if(!socket)return
    const old=socket
    socket=null
    old.readyState=3
    old.emit('close')
    update()
  }
  const stop=subscribe('devices','phoneLink',(frame,send)=>{
    const {connection,packet,step}=frame
    if(frame.open){
      drop()
      socket=Object.assign(new EventEmitter(),{connection,readyState:1,
        send(text){if(this!==socket||!send({connection,send:text}))throw Error('offline')},
        terminate(){if(this===socket){send({connection,disconnect:true});drop()}}})
      core.bind(socket)
      update()
    }else if(socket?.connection===connection){
      if(frame.closed)drop()
      else if(step){
        const owner=socket
        void screen.next(frame.body).catch(()=>({op:'pause'})).then(result=>{
          if(owner===socket)send({connection,step,result})
        })
      }else if(packet){
        socket.emit('message',JSON.stringify(packet),false)
        if(packet.pages||packet.capabilities)update()
      }
    }
  },drop)
  function watch(_,io){
    if(listener||io.signal.aborted)throw Error('offline')
    listener=io
    emit()
    return new Promise(resolve=>io.signal.addEventListener('abort',()=>{
      if(listener===io)listener=null
      resolve()
    },{once:true}))
  }
  const starts=new Map()
  async function action([fence,op,args,meta],io){
    if((epoch()??0)!==(fence??0)||closed)throw Error('stale')
    const query=['refresh','health','plan'].includes(op)
    const app=op==='start'&&args[0]?.app
    if(io?.signal.aborted)throw Error('offline')
    let independent=app&&Number.isSafeInteger(meta.generation)&&meta.generation<core.generation
    for(let i=meta.generation+1;independent&&i<=core.generation;i++){
      const prior=starts.get(i)
      independent=prior&&core.plans.has(prior.id)&&prior.app!==appKey(app)
    }
    if(!query&&(meta.incarnation!==incarnation||(meta.generation!==core.generation&&!independent)||meta.until<Date.now()||
       !Number.isFinite(meta.until)))throw Error('stale')
    let value,dispatched=false
    hints=Array.isArray(meta.hints)?meta.hints:[]
    try{
      switch(op){
        case 'refresh':value=core.refreshPages(!!args[0]);break
        case 'health':core.phoneStatus(true);break
        case 'plan':value=screen.plan(...args);break
        case 'start':{
          const command=mobile.start(...args)
          if(command){
            starts.set(core.generation,{id:command.id,app:appKey(app)})
            if(starts.size>12)starts.delete(starts.keys().next().value)
            value={id:command.id,reviewTransfer:command.reviewTransfer}
          }else value=null
          break
        }
        case 'cancel':value=mobile.cancel(...args);break
        case 'handoff':value=mobile.handoff(...args);break
        case 'lookup':value=mobile.lookup(args[0],{...args[1],onDispatch:()=>{dispatched=true}});break
        case 'wechat':{
          const item=args[0]
          if([...core.plans.values()].some(p=>p.wechatTarget&&!p.orphan&&p.until>Date.now()))break
          value=mobile.wechat({...item,callbackId:meta.id},args[1])
          break
        }
        case 'dispatch':
          if(!args[0]?.selfCheck||Object.keys(args[0]).some(k=>!['selfCheck','id'].includes(k)))throw Error('denied')
          value=mobile.dispatch(...args)
          break
        default:throw Error('denied')
      }
    }finally{hints=[]}
    value=await value
    if((epoch()??0)!==(fence??0))throw Error('stale')
    return {view:view(),value,dispatched}
  }
  const timer=setInterval(()=>{try{core.reflect()}catch{stats.record('auditError')}},30000).unref()
  return {core,mobile,watch,action,status:()=>({unmatched:core.receiptGaps(),online:core.online,attached:!!listener,active:core.plans.size}),
    close(){closed=true;clearInterval(timer);stop();drop();core.close();screen.cancel();stats.flush()}}
}
