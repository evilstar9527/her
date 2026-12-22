import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {STATE_DIR} from '../src/infrastructure/config.mjs'
import {supervisor} from '../src/tasks/supervisor.mjs'
import {horizon} from '../src/tasks/horizon.mjs'
import {agentRuntime} from '../src/tasks/runtime.mjs'
import {conversationalMind} from '../src/mind/dialogue.mjs'
import {taskHub} from '../src/tasks/hub.mjs'

const dir=()=>mkdtempSync(join(STATE_DIR,'supervisor-'))
const wait={action:'wait',reason:'等待取样',milestones:['明天取样'],nextMinutes:60}
const read={action:'execute',reason:'读取',milestones:[],request:{tool:'folo',operation:'unread.count',goal:'查看未读',workSpace:['personal'],context:''}}
const proposal=(name,args)=>({tool_calls:[{function:{name,arguments:JSON.stringify(args)}}]})
function setup(decide,folo){
  const base=dir(),agent=agentRuntime({file:join(base,'ledger.json')})
  const memory={agent},hub=taskHub({memory,core:{snapshot:()=>({})},clients:{folo}})
  const service=memory.horizon=horizon({file:join(base,'plans.json'),agent,execute:hub.execute,decide})
  const start=goal=>hub.turn({key:goal,utterance:goal})({tool:'plan',goal,context:'',operation:'start',workSpace:['personal'],authorization:goal})
  return {service,hub,start,agent}
}

test('主对话直接委派、查看进度并修改同一目标，过期指令不能覆盖新方向',async()=>{
  const {service,hub}=setup(async()=>wait)
  const mind=conversationalMind({},()=>assert.fail('second planner'))
  async function turn(user,name,args){
    const {observed}=hub.capture()
    const {execution}=await mind({utterance:user,context:{currentTasks:observed}},
      {textChannel:true,prefetch:proposal(name,args)})
    return hub.turn({key:user,utterance:user,observed,textChannel:true})(execution)
  }
  const {taskId}=await turn('三天跟踪未读','assign',{goal:'三天跟踪未读',workSpace:['personal']})
  await service.tick()
  const {observed}=hub.capture()
  assert.equal(observed[0].progress.next,'明天取样')
  const args={target:taskId,operation:'update',goal:'只看上午'}
  await turn('只看上午','revise',args)
  assert.equal(service.rows()[0].progress.latest,'只看上午')
  const stale=service.command({...args,authorization:'改成下午'},{key:'late',utterance:'改成下午',observed})
  assert.equal(stale.status,'blocked')
  assert.equal(service.rows().length,1)
  assert.equal(service.detail(taskId).original,'三天跟踪未读')
})
test('慢规划不阻塞其他目标，改方向中断旧规划，迟到的工具提案失效',{timeout:3000},async()=>{
  const gate=Promise.withResolvers(),fast=Promise.withResolvers()
  let signal,calls=0
  const {service,start}=setup(async(data,tools,s)=>{
    if(data.goal==='慢'&&!data.amendments.length){signal=s;return gate.promise}
    fast.resolve()
    return wait
  },async()=>{calls++;return {count:1}})
  const {taskId}=await start('慢')
  await start('快')
  const pending=service.tick()
  await fast.promise
  assert.equal(signal.aborted,false)
  service.change(taskId,service.detail(taskId).version,'redirect','换个目标')
  assert.equal(signal.aborted,true)
  gate.resolve(read)
  await pending
  await service.tick()
  assert.equal(calls,0)
  assert.deepEqual(service.rows().map(x=>x.progress.stage),['waiting','waiting'])
})
test('暂停只撤销所属查询，迟到的回应不能把它改回成功',async()=>{
  const started=Promise.withResolvers(),gate=Promise.withResolvers()
  const {start,service,agent}=setup(async()=>read,async()=>{started.resolve();return gate.promise})
  const {taskId}=await start('观察')
  const running=service.tick()
  await started.promise
  assert.equal(service.rows()[0].progress.child.tool,'folo')
  service.change(taskId,service.detail(taskId).version,'pause')
  gate.resolve({count:5})
  await running
  assert.equal(agent.snapshot().find(x=>x.tool==='folo').status,'cancelled')
  assert.equal(service.rows()[0].state,'paused')
})
test('子进程独立，崩溃、超时和主动中断不影响下一次委派',async()=>{
  const entry=join(dir(),'mock.mjs')
  writeFileSync(entry,"process.on('message',({method})=>{if(method==='authorize')process.exit(1);if(method==='decide')process.send({value:process.pid})})")
  const worker=supervisor({entry})
  await assert.rejects(worker.authorize({}),/worker exited/)
  const ctrl=new AbortController()
  const pending=worker.review({},ctrl.signal)
  ctrl.abort()
  await assert.rejects(pending,{name:'AbortError'})
  await assert.rejects(supervisor({entry,timeout:80}).review({}),/timed out/)
  assert.notEqual(await worker.decide({},[]),process.pid)
})

test('语音委派只在当前轮确认接收，插话后旧回执不能抢话',async()=>{
  const {delegation}=await import('../src/channels/voice/delegation.mjs')
  const t={abort:new AbortController()},call={turn:t},spoken=[]
  const delegate=delegation({call,memory:{},discard(){},literal:(_,v)=>spoken.push(v.literal)})
  const selection={execution:{tool:'plan'}}
  const execute=()=>({pending:true,literal:'收到，后台跟进。'})
  await delegate(t,selection,execute)
  call.turn={}
  await delegate(t,selection,execute)
  assert.deepEqual(spoken,['收到，后台跟进。'])
})

test('回放能识别主对话直接委派与调整，不能误计为普通回答',async()=>{
  const {predictor}=await import('../src/mind/replay.mjs')
  for(const operation of ['start','update','pause','stop','resume']){
    const execution={tool:'plan',goal:'统计',operation,target:'plan:a'}
    const result=await predictor('test',async()=>({execution}))({})
    assert.equal(result.name,operation==='start'?'delegate':'revise')
    if(operation!=='start')assert.equal(result.target,'plan:a')
  }
})

test('三个自主目标同时推进，第四个等待，已保存的初始计划在第一次执行前可见',async()=>{
  const gate=Promise.withResolvers(),started=[]
  const {service,start,hub}=setup(async data=>{started.push(data);await gate.promise;return wait})
  const goal='分阶段核实',milestones=['先读来源并核对日期','比较差异，以原始记录验收']
  const result=await hub.turn({key:goal,utterance:goal})({tool:'plan',operation:'start',workSpace:['personal'],goal,context:'',authorization:goal,milestones})
  assert.equal(service.rows().find(x=>x.id===result.taskId).progress.next,milestones[0])
  for(const name of ['二','三','四'])await start(name)
  const pending=service.tick()
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(started.length,3)
  assert.deepEqual(started.find(x=>x.goal===goal).milestones,milestones)
  gate.resolve()
  await pending
  await service.tick()
  assert.equal(started.length,4)
  service.close()
})
