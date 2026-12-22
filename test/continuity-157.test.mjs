import '../scripts/test-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {STATE_DIR} from '../src/infrastructure/config.mjs'
import {migrate,saveStateText,taskSnapshot,pendingSteps} from '../src/infrastructure/storage/state.mjs'
import {taskLedger} from '../src/tasks/ledger.mjs'
import {agentRuntime} from '../src/tasks/runtime.mjs'
const file=join(STATE_DIR,'private/runtime.json')
const role=r=>{process.env.HER_SERVICE_ROLE=r}
migrate()
saveStateText(file,'[]')
const step=id=>({goalId:id,stepId:id,executor:'plan',taskId:id,runId:id,epoch:0,at:Date.now(),tool:'plan',status:'pending',deadline:Date.now()+60000})
function add(id){
  role('conversation')
  const front=taskLedger(file)
  front.commit([...front.initial,step(id)])
  role('execution')
}
for(const state of ['completed','cancelled','paused','failed']){
  test('receipt for a newly imported step survives restart: '+state,()=>{
    role('execution')
    const ledger=taskLedger(file),engine=agentRuntime({ledger,file})
    add(state)
    ledger.drain()
    engine.settle('plan',state,state,state)
    assert.equal(engine.snapshot().at(-1).status,state)
    assert.equal(engine.checkpointReady(),true)
    assert.equal(pendingSteps(),0)
    assert.equal(agentRuntime({ledger:taskLedger(file),file}).snapshot().at(-1).status,state)
  })
}
test('stale writer cannot revive cancelled task and nested edits survive reload',()=>{
  add('conflict')
  const first=taskLedger(file),other=taskLedger(file)
  first.initial.at(-1).status='cancelled'
  first.commit(first.initial)
  other.initial.at(-1).status='completed'
  assert.throws(()=>other.commit(other.initial),/stale/)
  const merged=other.merge(other.initial)
  assert.equal(merged.at(-1).status,'cancelled')
  add('nested')
  const active=other.merge(merged)
  active.at(-1).plan=['first']
  other.commit(active)
  const refreshed=first.merge(first.initial)
  refreshed.at(-1).plan.push('second')
  first.commit(refreshed)
  assert.deepEqual(taskSnapshot().rows.at(-1).plan,['first','second'])
})

import {deviceDeliveries,taskInputs,taskQueue,stateText} from '../src/infrastructure/storage/state.mjs'
import {mobileResume} from '../src/execution/service.mjs'
import {supervisor} from '../src/tools/mobile/lifetime.mjs'
import {validateService,contracts} from '../src/shared/services.mjs'
const phone=join(STATE_DIR,'voice/continuity.json')
const id='11111111-2222-4333-8444-555555555555'
const attempt='21111111-2222-4333-8444-555555555555'
const job={paused:'offline',attempt,steps:2,remaining:100000,deadline:Date.now()+100000,
  goal:'检查订单',permissions:{checkout:true},issued:['checkout']}
test('bounded projections and fenced mobile recovery never renew spent permissions',()=>{
  delete process.env.HER_SERVICE_ROLE
  saveStateText(join(STATE_DIR,'private/memory.json'),JSON.stringify({next:1,notes:[],fence:5}))
  role('conversation')
  saveStateText(phone,JSON.stringify({epoch:5,version:1,speech:['private'],pending:[{app:'商店',id,job}],
    history:[{runId:id,id:'mobile:'+id,detail:'private',summary:'answer'}]}))
  saveStateText(join(STATE_DIR,'voice/task-dialog.json'),JSON.stringify({epoch:5,rows:[
    {id:'test',original:'private',turns:[{key:'test',delivery:'sent',answer:'private',trace:{content:'private'}}]}]}))
  role('devices')
  assert.throws(()=>taskInputs(5),/denied/)
  assert.ok(!JSON.stringify(deviceDeliveries()).includes('private'))
  role('execution')
  assert.throws(()=>stateText(phone),/boundary/)
  assert.throws(()=>saveStateText(phone,'{}'),/mismatch/)
  assert.ok(!JSON.stringify(taskInputs(5)).includes('private'))
  assert.equal(taskInputs(5).mobile[0].summary,undefined)
  assert.equal(taskInputs(5,{runId:id,taskId:'mobile:'+id}).mobile[0].summary,'answer')
  assert.equal(mobileResume([4,id,attempt]),undefined)
  assert.equal(mobileResume([5,id,id]),undefined)
  const plan=mobileResume([5,id,attempt])
  assert.equal(plan.observeOnly,true)
  assert.equal(plan.semantic.permission.checkout,false)
})
test('on phone reconnect an outstanding resume cannot start a second worker',async()=>{
  let generation=1,count=0
  const p={job:structuredClone(job),app:'商店'},state={locked:false,pages:[]}
  const engine=supervisor({now:Date.now,plans:new Map([[id,p]]),save:()=>true,
    screen:{start(){count++}},online:()=>true,refreshPages:async()=>{},pageState:()=>state,
    connection:()=>generation,resume:async()=>{generation++;return mobileResume([5,id,attempt])}})
  await engine.tick()
  assert.equal(count,0)
})
test('runtime drift is observable even when the queue is empty',()=>{
  role('execution')
  const ledger=taskLedger(file)
  assert.equal(ledger.audit(ledger.initial).drift,0)
  ledger.initial.at(-1).status='failed'
  assert.equal(ledger.audit(ledger.initial).drift,1)
  assert.equal(taskQueue().admissions,0)
  add('audit')
  assert.ok(taskQueue().oldest>0)
  assert.equal(ledger.audit(ledger.initial),undefined)
  ledger.drain()
})
test('RPC rejects malformed mutations before invocation and invalid replies',()=>{
  let count=0
  const methods=Object.fromEntries(['status',...contracts.execution.split(' ')].map(k=>[k,()=>++count]))
  const api=validateService('execution',methods)
  assert.throws(()=>api.received([5,'plan','key','stale',null]),/denied/)
  assert.equal(count,0)
  assert.throws(()=>api.claim([5,true]),/invalid-response/)
  assert.equal(count,1)
})
