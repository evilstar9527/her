import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {randomUUID} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {companionCore} from '../src/core/mobile.mjs'
import {mobileOpration} from '../src/tools/mobile/index.mjs'
import {budget} from '../src/tools/mobile/lifetime.mjs'
import {prepareScreen} from '../src/tools/mobile/screen.mjs'

import {agentRuntime} from '../src/tasks/runtime.mjs'
function scenario(){
  const file=join(process.env.HER_HOME,randomUUID()+'.json')
  let clock=Date.now(),guard,core,mobile,socket,locked=false
  const starts=[],commands=[]
  const screen={guard(fn){guard=fn},cancel(){},verified(){},start(plan){
    starts.push(plan)
    return prepareScreen(plan).command
  }}
  function connect(){
    const s=socket=Object.assign(new EventEmitter(),{readyState:1,terminate(){s.emit('close')},send(msg){
      if(msg==='pages?')queueMicrotask(()=>s.emit('message',JSON.stringify({pages:[],locked})))
      if(msg.startsWith('screen:{'))commands.push(JSON.parse(msg.slice(7)))
    }})
    core.bind(s)
    s.emit('message',JSON.stringify({pages:[]}))
  }
  let agent
  function boot(){
    agent=agentRuntime({file:file+'.runtime',now:()=>clock})
    core=companionCore({agent},screen,file,()=>clock)
    mobile=mobileOpration(core,screen)
    connect()
  }
  boot()
  const plan={app:'美团',goal:'一份餐，到结算页接管',objective:true,
    semantic:{permission:{cart:true,freeOption:true,checkout:true,showResult:true,reviewTransfer:true}}}
  const {id}=mobile.start(plan)
  agent.session('meal').run({tool:'mobile',operation:'start'},{},()=>({id:'mobile:'+id,runId:id}))
  return {id,starts,commands,connect,status:()=>agent.snapshot()[0].status,get core(){return core},file,
    drop(){socket.terminate()},restart(){core.close();boot()},
    admit:(key,op,report)=>guard(key,{op},report),cancel:()=>mobile.cancel('',{all:true}),
    async advance(ms,lock=false){clock+=ms;locked=lock;await core.resume()},
    packet:(key,data)=>socket.emit('message',JSON.stringify({id:key,message:'回执',...data}))}
}

test('锁屏、断网、重启共用预算，已发出的加购不可再次发出，迟到回执隔离',async()=>{
  const s=scenario(),{id,commands}=s
  try{
    assert.equal(s.core.inflight(),null)
    assert.equal(commands[0].timeoutMs,budget.active)
    await s.advance(5000)
    assert.ok(s.admit(id,'cart'))
    assert.deepEqual(JSON.parse(readFileSync(s.file)).pending[0].job.issued,['cart'])
    s.packet(id,{paused:true})
    await s.advance(125000,true)
    assert.equal(s.status(),'paused')
    assert.equal(commands.length,1)
    s.restart()
    await s.advance(3000)
    assert.equal(commands.length,2)
    assert.equal(s.status(),'pending')
    const next=commands[1]
    assert.notEqual(next.id,id)
    assert.equal(next.cart,false)
    assert.equal(next.timeoutMs,budget.active-5000)
    assert.ok(!s.admit(next.id,'cart'))
    s.packet(id,{verified:true,moved:true})
    assert.ok(s.core.plans.has(id))
    s.drop()
    await s.advance(60000)
    assert.equal(commands.length,2)
    s.connect()
    await s.advance(3500)
    assert.equal(commands.length,3)
    assert.ok(s.admit(commands[2].id,'checkout'))
    s.restart()
    await s.advance(3500)
    assert.equal(commands[3].observeOnly,true)
    assert.equal(commands[3].checkout,false)
    assert.equal(commands[3].cart,false)
    s.packet(commands[3].id,{verified:true,moved:true})
    assert.equal(s.core.plans.size,0)
    s.restart()
    await s.advance(5000)
    assert.equal(commands.length,4)
    assert.equal(s.status(),'completed')
  }finally{s.core.close()}
})
test('取消和总时限终止挂起任务，不因解锁而恢复',async()=>{
  for(const cancel of [true,false]){
    const s=scenario()
    s.packet(s.id,{paused:true})
    if(cancel)s.cancel()
    await s.advance(budget.wall+1)
    assert.equal(s.core.plans.size,0)
    s.restart()
    await s.advance(5000)
    assert.equal(s.commands.length,1)
    s.core.close()
  }
})
test('执行进程无响应后换新编号，最多签发一百步',async()=>{
  const s=scenario()
  await s.advance(41000)
  await s.advance(3000)
  const key=s.commands.at(-1).id
  assert.notEqual(key,s.id)
  for(let i=0;i<100;i++)assert.ok(s.admit(key,'scroll'))
  assert.equal(s.admit(key,'scroll'),false)
  s.core.close()
})

test('真正终止页面子进程，主管保留任务并在新进程恢复',async()=>{
  const {fork}=await import('node:child_process')
  const {once}=await import('node:events')
  const {mobileRuntime}=await import('../src/tools/mobile/runtime.mjs')
  const workers=[],sent=[]
  let clock=Date.now()
  const screen=mobileRuntime(process.env.HER_HOME,{
    spawn(){
      const worker=fork(new URL('../src/tools/mobile/worker.mjs',import.meta.url),[],{
        env:{...process.env,HER_OFFLINE:'1'},stdio:['ignore','ignore','ignore','ipc']})
      workers.push(worker)
      return worker
    },
    onFailure:id=>core.pause(id,'worker')
  })
  const core=companionCore({},screen,join(process.env.HER_HOME,randomUUID()+'.json'),()=>clock)
  const phone=Object.assign(new EventEmitter(),{readyState:1,send(msg){
    if(msg==='pages?')queueMicrotask(()=>phone.emit('message',JSON.stringify({pages:[],locked:false})))
    if(msg.startsWith('screen:{'))sent.push(JSON.parse(msg.slice(7)))
  },terminate(){}})
  try{
    core.bind(phone)
    phone.emit('message',JSON.stringify({pages:[]}))
    const cmd=mobileOpration(core,screen).start({app:'示例',goal:'浏览首页',objective:true,readOnly:true,semantic:{permission:{}}})
    await once(workers[0],'spawn')
    const exit=once(workers[0],'exit')
    workers[0].kill('SIGKILL')
    await exit
    assert.equal(core.plans.get(cmd.id).job.paused,'worker')
    clock+=4000
    await core.resume()
    assert.equal(sent.length,2)
    assert.notEqual(sent[1].id,cmd.id)
    assert.equal(workers.length,2)
    assert.equal(core.plans.size,1)
  }finally{core.close();screen.cancel()}
})
test('暂停期间迟到的未核实回执不能终止任务',async()=>{
  const s=scenario()
  try{
    s.core.pause(s.id,'worker')
    s.packet(s.id,{})
    await new Promise(resolve=>setImmediate(resolve))
    assert.equal(s.core.plans.get(s.id)?.job.paused,'worker')
    await s.advance(3000)
    assert.equal(s.commands.length,2)
  }finally{s.core.close()}
})

test('复用与失败原因跨重启汇总，过期回执不能给本轮增加经验',async()=>{
  const s=scenario()
  try{
    assert.ok(s.admit(s.id,'tap',{reused:true,revision:1,cause:'loop',native:3,cached:2}))
    s.restart()
    await s.advance(3000)
    const next=s.commands.at(-1).id
    assert.ok(!s.admit(s.id,'tap',{reused:true}))
    assert.ok(s.admit(next,'tap',{cause:'不可持久化的原文'}))
    s.packet(next,{verified:true,moved:true})
    const db=JSON.parse(readFileSync(s.file))
    assert.deepEqual(db.history.at(-1).learning,{steps:2,reused:1,replanned:true,resumes:1,causes:['loop'],navigation:2,native:3,deviceHits:2})
  }finally{s.core.close()}
})
test('复盘改道只可重开独立查询，沿用预算，暂停和重启不恢复已消耗的重开能力',async()=>{
  const {supervisor,checkpoint}=await import('../src/tools/mobile/lifetime.mjs')
  const {planner}=await import('../src/tools/mobile/planner.mjs')
  const read={app:'示例',goal:'查询示例',query:'示例',objective:true,readOnly:true,semantic:{permission:{}}}
  const job=checkpoint('first',read,0)
  const audit=async(_,v)=>v.proposal?{verdict:'replan',reenter:true,evidence:[0],cause:'loop',strategy:'重选入口'}:{}
  const evaluate=async task=>{
    const p=planner(audit,task,join(process.env.HER_HOME,randomUUID()+'.json'))
    const input={nodes:[{label:'入口',id:0}],history:[],allowed:[],journey:{here:[]}}
    await p.prepare(input)
    return (await p.evaluate(input,{op:'stop'})).op
  }
  assert.equal(await evaluate(read),'reenter')
  assert.notEqual(await evaluate({...read,readOnly:false}),'reenter')
  assert.notEqual(await evaluate({...read,previous:{}}),'reenter')
  let now=0,command
  const p={...read,job}
  const life=supervisor({plans:new Map([['logical',p]]),now:()=>now,save:()=>true,online:()=>true,
    refreshPages:async()=>{},pageState:()=>({locked:false,pages:[]}),transition(){},
    screen:{cancel(){},start:r=>prepareScreen(r).command},send:s=>{command=JSON.parse(s.slice(7));return true}})
  life.attach('logical',p)
  now=4000
  assert.ok(life.guard('first',{op:'reenter'}))
  assert.ok(life.pause('first','device'))
  now+=3000
  await life.tick()
  assert.equal(command.freshEntry,true)
  assert.equal(command.timeoutMs,budget.active-4000)
  assert.equal(job.steps,1)
  assert.equal(life.guard(command.id,{op:'reenter'}),false)
  assert.equal(life.guard('first',{op:'tap'}),false)
})
test('动态页面编号变化时同一入口仍能引发复盘，但不能仅凭重复自动重开',async()=>{
  const {planner}=await import('../src/tools/mobile/planner.mjs')
  const task={app:'示例',goal:'查询示例',query:'示例',objective:true,readOnly:true,semantic:{permission:{}}}
  const input={nodes:[{label:'入口',id:7}],history:[{op:'tap',label:'入口'}],allowed:[['tap',7]],journey:{here:[]}}
  const p=planner(async(_,v)=>v.repeated?{verdict:'replan',reenter:true,evidence:[7],cause:'loop'}:{},task,join(process.env.HER_HOME,randomUUID()+'.json'))
  await p.prepare(input)
  assert.equal((await p.evaluate(input,{op:'tap',id:7})).op,'reenter')
  assert.equal((await p.evaluate({...input,history:[]},{op:'tap',id:7})).op,'tap')
})

test('独立只读浏览也能自主换入口，不能重开依赖现场或已消费的任务',async()=>{
  const {independentRead,checkpoint,continuation}=await import('../src/tools/mobile/lifetime.mjs')
  const task={app:'示例',objective:true,goal:'阅读频道',readOnly:true,semantic:{routine:'browse',permission:{}}}
  const job=checkpoint('first',task,0)
  assert.ok(job.canReenter)
  for(const override of [{readOnly:false},{previous:{}},{observeOnly:true},{resume:true},{baseline:true},{semantic:{permission:{}}}])
    assert.equal(independentRead({...task,...override}),false)
  job.canReenter=false
  job.reenter=true
  const next=continuation({...task,job},100)
  assert.equal(prepareScreen(next).command.freshEntry,true)
  assert.equal(independentRead(next),false)
})

test('unverified device receipts retain only known diagnostics',()=>{
  for(const message of ['独立屏未连接。','独立屏未连接。私人内容']){
    const s=scenario()
    try{
      s.core.event('screen-result:'+s.id+':'+message)
      const row=s.core.taskHistory().find(r=>r.runId===s.id)
      assert.equal(row.outcome,'unverified')
      assert.equal(row.deviceStatus,message==='独立屏未连接。'?message:undefined)
    }finally{s.core.close()}
  }
})
