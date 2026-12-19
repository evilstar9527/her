import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {STATE_DIR} from '../src/infrastructure/config.mjs'
import {migrate,saveStateText,taskEvents} from '../src/infrastructure/storage/state.mjs'
import {digest} from '../src/tasks/goals.mjs'
import {agentRuntime} from '../src/tasks/runtime.mjs'
import {verdict} from '../src/tasks/lifecycle.mjs'
import {modelLanes} from '../src/infrastructure/models/lanes.mjs'
import {backgroundChannel} from '../src/channels/voice/background.mjs'
import {mobileDialogue} from '../src/tools/mobile/dialogue.mjs'

test('重启后按任务和运行双标识补账，无回执的写操作不重放',async()=>{
  migrate()
  const file=join(STATE_DIR,'private/runtime.json')
  const row={goalId:'g',stepId:'s',at:10,epoch:0,tool:'wechat',executor:'mobile',
    taskId:'mobile:chat',runId:'one',effect:true,status:'executing'}
  saveStateText(file,JSON.stringify([row]))
  const agent=agentRuntime({file,now:()=>100})
  const receipt={id:row.taskId,runId:row.runId,outcome:'completed'}
  assert.equal(agent.reconcileReceipts({mobile:[{...receipt,id:'other'},{...receipt,runId:'two'}]}),0)
  assert.equal(await agent.recover(assert.fail),0)
  assert.equal(agent.snapshot()[0].status,'unverified')
  assert.equal(agent.reconcileReceipts({mobile:[receipt]}),1)
  assert.equal(agent.reconcileReceipts({mobile:[{...receipt,outcome:'failed'}]}),0)
  assert.equal(agentRuntime({file,now:()=>200}).snapshot()[0].status,'completed')
  assert.equal(verdict({tool:'work'},{status:'failed',id:'work:1'}),'failed')
})

test('长期任务跨天保留期限，只有已验收的计划才能补全结果',()=>{
  let now=1
  const agent=agentRuntime({now:()=>now})
  const day=86400000,id='plan:one'
  agent.session('plan').run({tool:'plan',operation:'start'},{},()=>({taskId:id,runId:id,pending:true,deadline:30*day}))
  now+=2*day
  assert.equal(agent.snapshot()[0].status,'pending')
  const finish=verified=>agent.reconcileReceipts({plans:[{id,runId:id,at:now,summary:'done',state:'completed',verified}]})
  finish(0)
  assert.equal(agent.snapshot()[0].status,'unverified')
  assert.equal(finish(1),1)
  assert.equal(agent.snapshot()[0].status,'completed')
  assert.equal(finish(1),0)
})

test('事件只含目标和状态元数据，按记忆边界隔离',()=>{
  migrate()
  const id='plan:second',goals=new Set([digest(id)])
  const data=JSON.stringify({rows:[{id,version:1,state:'running',goal:'private-text'}]})
  saveStateText(join(STATE_DIR,'private/plans.json'),data)
  const events=taskEvents(STATE_DIR,goals)
  assert.equal(events.length,1)
  assert.equal(events[0].kind,'running')
  assert.ok(!JSON.stringify(events).includes('private-text'))
  assert.deepEqual(taskEvents(STATE_DIR,goals,Date.now()+1000),[])
})

test('后台占满不阻塞对话，取消排队请求释放名额，连续对话不饿死任务',async()=>{
  const lane=modelLanes({limit:1,grace:20})
  const gate=Promise.withResolvers(),talk=Promise.withResolvers()
  const busy=lane.background(()=>gate.promise)
  const cancel=new AbortController()
  const queued=lane.background(assert.fail,cancel.signal)
  assert.equal(await lane.foreground(()=>42),42)
  cancel.abort()
  await assert.rejects(queued,{name:'AbortError'})
  const voice=lane.foreground(()=>talk.promise)
  const later=lane.background(()=>7)
  gate.resolve()
  await busy
  assert.equal(await later,7)
  talk.resolve()
  await voice
})

test('挂断取消播报但不中断已派发操作',async()=>{
  const result=Promise.withResolvers()
  const channel=backgroundChannel({watch:p=>p,record(){},current:()=>true,canNotify:()=>false,notify:assert.fail,version:()=>0})
  const turn={abort:new AbortController()}
  const original=turn.abort
  const response=channel.dispatch(turn,result.promise,'收到',{waitMs:0})
  turn.abort.abort()
  assert.equal((await response).literal,'收到')
  assert.equal(original.signal.aborted,false)
  result.resolve({literal:'done'})
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(channel.size,0)
})

test('补标点时复用飞行中的纯回复，动作必须重新判断',async()=>{
  for(const name of ['reply','compose']){
    const ready=Promise.withResolvers()
    const think=async(_,io)=>({answer:(await io.prefetch)?'hit':'miss'})
    think.prepare=()=>ready.promise
    const agent=mobileDialogue(assert.fail,{think,clock:()=>1})
    const preview=agent.prepare('你好呀',{active:[]},new AbortController(),()=>{},()=>true)
    const result=agent.resolve('你好呀。',{preview})
    ready.resolve({tool_calls:[{function:{name}}]})
    assert.equal((await result).answer,name==='reply'?'hit':'miss')
  }
})

test('计划已入库但提交进程尚未写回 ID，使用幂等键恢复原计划',async()=>{
  migrate()
  const file=join(STATE_DIR,'private/runtime.json'),goalId=digest('planned')
  const row={goalId,stepId:'s2',at:10,epoch:0,tool:'plan',operation:'start',effect:true,status:'executing'}
  saveStateText(file,JSON.stringify([row]))
  const agent=agentRuntime({file,now:()=>100})
  const id='plan:'+goalId
  assert.equal(agent.reconcileReceipts({plans:[{id,runId:id,at:12,state:'running'}]}),1)
  assert.equal(agent.snapshot()[0].taskId,id)
  assert.equal(agent.snapshot()[0].status,'pending')
  assert.equal(await agent.recover(assert.fail),0)
})

test('保存回执短暂失败仅重试落盘，不重复执行',async()=>{
  let saves=0,writes=0,stored
  const agent=agentRuntime({checkpoint(rows){
    if(++saves===2)throw Error('busy')
    stored=structuredClone(rows)
  }})
  agent.session('once').run({tool:'memory',operation:'put'},{},()=>{writes++;return {changed:true}})
  assert.equal(stored[0].status,'executing')
  assert.equal(await agent.recover(assert.fail),0)
  assert.equal(stored[0].status,'completed')
  assert.equal(writes,1)
})

test('旧计划补入总账一次，不复制正文，不重启计划，不越过遗忘边界',()=>{
  const saved=[]
  const agent=agentRuntime({epoch:()=>50,now:()=>100,checkpoint:rows=>saved.push(structuredClone(rows))})
  const plan=created=>{
    const id='plan:'+digest(created)
    return {id,runId:id,created,at:80,state:'running',title:'private-plan'}
  }
  const audit=()=>agent.reconcileReceipts({plans:[plan(40),plan(60)]})
  assert.equal(audit(),1)
  assert.equal(audit(),0)
  assert.equal(saved.length,1)
  assert.equal(saved[0].length,1)
  assert.equal(saved[0][0].status,'pending')
  assert.equal(saved[0][0].goalId,digest(60))
  assert.ok(!JSON.stringify(saved).includes('private-plan'))
})
