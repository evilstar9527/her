import '../scripts/test-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {readFileSync,readdirSync} from 'node:fs'
import {setTimeout as wait} from 'node:timers/promises'
import {STATE_DIR} from '../src/infrastructure/config.mjs'
import {taskSnapshot,memoryVersion,commitMemory,memoryDocument,migrate,pendingSteps,stateText,saveStateText,readSnapshot} from '../src/infrastructure/storage/state.mjs'
import {taskLedger} from '../src/tasks/ledger.mjs'
import {planService} from '../src/execution/plans.mjs'
import {agentRuntime} from '../src/tasks/runtime.mjs'
import {taskDialog} from '../src/tasks/dialog.mjs'
import {consumeObservations} from '../src/shared/receipts.mjs'
import {observer} from '../src/devices/observations.mjs'
import {Flight,queueMessageId} from '../src/tasks/session-adapter/flight.mjs'
import {horizon} from '../src/tasks/horizon.mjs'
const file=join(STATE_DIR,'private/runtime.json'),mem=join(STATE_DIR,'private/memory.json')
const role=name=>{process.env.HER_SERVICE_ROLE=name}
migrate()
saveStateText(mem,JSON.stringify({next:1,notes:[],cursor:null}))
saveStateText(file,'[]')
test('execution and devices can read only a version, not private notes',()=>{
  role('conversation')
  const before=memoryVersion()
  const doc=memoryDocument()
  commitMemory(doc.revision,{...doc.value,fence:3,next:2,notes:[{id:1,quote:'private-test'}]})
  for(const name of ['execution','devices']){
    role(name)
    assert.throws(()=>memoryDocument(),/boundary/)
    assert.throws(()=>stateText(mem),/boundary/)
    assert.throws(()=>readSnapshot(STATE_DIR,['private/memory.json']),/boundary/)
    const next=memoryVersion()
    assert.equal(next.fence,3)
    assert.notEqual(before.context,next.context)
    assert.deepEqual(Object.keys(next).sort(),['context','fence'])
  }
})
test('concurrent admission and execution preserve steps across crash and restart',()=>{
  role('conversation')
  const front=taskLedger(file)
  const a={goalId:'a',at:Date.now(),epoch:3,status:'executing',stepId:'A'}
  const b={...a,goalId:'b',stepId:'B',owner:'execution'}
  assert.throws(()=>saveStateText(file,'[]'),/writer mismatch/)
  front.commit([a])
  assert.equal(pendingSteps(),1)
  assert.deepEqual(taskSnapshot().rows,[a])
  role('execution')
  const engine=taskLedger(file)
  engine.commit([a,b])
  role('conversation')
  a.status='completed'
  front.commit(front.merge([a]))
  assert.deepEqual(taskSnapshot().rows,[a,b])
  role('execution')
  taskLedger(file).drain()
  assert.equal(pendingSteps(),0)
  assert.deepEqual(JSON.parse(stateText(file)),[a,b])
  const active=agentRuntime({ledger:taskLedger(file),file,epoch:()=>3})
  assert.equal(active.snapshot().find(x=>x.stepId==='B').status,'unverified')
  assert.ok(active.checkpointReady())
})
test('device receipt survives loss of the foreground, without rewriting the conversation',async()=>{
  const path=join(STATE_DIR,'voice/task-dialog.json')
  const f=new Flight({},()=>{}),id='codex:test',key='test-key',at=Date.now()-12000
  f.add(key,'hello',0,'h')
  const d={epoch:3,rows:[{id,flight:f.map,turns:[{at,key,delivery:'sent',trace:{}}]}]}
  const raw=JSON.stringify(d)
  role('conversation')
  saveStateText(path,raw)
  role('devices')
  const stream={page:async()=>({historyId:'h',events:[{uid:'u',ts:at,role:'user',text:'hello',clientId:queueMessageId(key),phase:'completed'}]})}
  const monitor=taskDialog({epoch:()=>3,stream,observations:observer()})
  try{await monitor.recover()}finally{monitor.close()}
  assert.throws(()=>stateText(path),/boundary/)
  role('conversation')
  assert.deepEqual(JSON.parse(stateText(path)),d)
  role('execution')
  consumeObservations(d)
  assert.equal(d.rows[0].turns[0].delivery,'consumed')
  assert.equal(d.rows[0].turns[0].phase,'completed')
  const old=JSON.parse(raw)
  old.epoch=4
  consumeObservations(old)
  assert.equal(old.rows[0].turns[0].delivery,'sent')
})
test('execution owns real checkpoints while the conversation is offline',async()=>{
  role('execution')
  const original='每天查看未读数'
  const steps=[{action:'read',reason:'读取',milestones:['统计'],request:{tool:'folo',operation:'unread.count',workSpace:['personal'],goal:'统计',context:''}}]
  let calls=0
  const svc=planService({decide:async()=>steps.shift()??{action:'wait',nextMinutes:60,reason:'等待',milestones:[]}},{context:async()=>({}),clients:{folo:async()=>({count:++calls})}})
  try{
    const result=svc.methods.command([3,{operation:'start',goal:original,authorization:original,workSpace:['personal']},{key:'new-key',utterance:original}])
    for(let i=0;i<80&&!calls;i++)await wait(20)
    assert.equal(calls,1)
    const row=taskSnapshot().rows.find(x=>x.tool==='folo')
    assert.equal(row.status,'completed')
    assert.equal(row.owner,'execution')
    assert.ok(result.taskId)
  }finally{svc.close()}
})
test('channel effects cannot be claimed twice even after a crash',async()=>{
  role('execution')
  const planFile=join(STATE_DIR,'private/plans.json')
  const db=JSON.parse(stateText(planFile))
  const p=db.rows[0]
  p.child={channel:true,key:p.id+'/test',expires:Date.now()+60000,request:{tool:'mobile'}}
  p.state='running'
  delete p.notify
  saveStateText(planFile,JSON.stringify(db))
  const open=()=>horizon({file:planFile,epoch:()=>3,workers:{},durable:true})
  const first=open()
  const job=first.claim()
  assert.ok(job)
  first.close()
  const next=open()
  assert.equal(next.claim(),undefined)
  assert.equal(next.received(job.id,job.key,job.version-1,'x'),false)
  assert.equal(next.received(job.id,job.key,job.version,'ok'),true)
  assert.equal(next.received(job.id,job.key,job.version,'ok'),false)
  next.close()
})
test('service implementations cannot call conversation or open its memory document',()=>{
  for(const name of ['devices','execution','memory']){
    for(const f of readdirSync('src/'+name).filter(x=>x.endsWith('.mjs'))){
      const src=readFileSync('src/'+name+'/'+f,'utf8')
      assert.doesNotMatch(src,/\brequest\(['"]conversation['"]/)
      if(name!=='memory')assert.doesNotMatch(src,/\bmemoryDocument\b/)
    }
  }
})

import {resultStore} from '../src/tasks/results.mjs'
import {androidStatus} from '../src/devices/android.mjs'
test('two live result stores share handles and merge counters without storing content',async()=>{
  const results=join(STATE_DIR,'private/tool-results.json')
  const open=()=>resultStore({file:results,epoch:()=>3})
  const a=open(),b=open()
  const query={tool:'folo',operation:'entries.get',workSpace:['personal']}
  const one=a.begin(query),two=b.begin(query)
  const ref=one.bind('article','first')
  const other=two.bind('article','second')
  for(const item of [one,two]){
    await item.choose({api:async()=>true})
    item.finish({items:['secret body']})
  }
  assert.equal(b.begin(query).resolve(ref,'article').id,'first')
  assert.equal(a.begin(query).resolve(other,'article').id,'second')
  assert.equal(JSON.parse(stateText(results)).stats.api.ok,2)
  assert.ok(!stateText(results).includes('secret body'))
})
test('Android status expires without an extra probe and cannot carry user data',()=>{
  let t=1000
  const phone=androidStatus(()=>t)
  phone.observe({at:t,online:true,display:true,actions:true,inbox:false,power:false,content:'secret'})
  assert.equal(phone.snapshot().state,'ready')
  assert.equal(phone.snapshot().content,undefined)
  t+=12000
  assert.deepEqual(phone.snapshot(),{state:'unknown'})
  phone.observe({online:false})
  assert.equal(phone.snapshot().state,'offline')
})
test('memory outage does not spend the plan budget. Resume after restart keeps the same goal',async()=>{
  role('execution')
  const path=join(STATE_DIR,'private/isolated-plan.json')
  const original='每天读取一次未读数量'
  let calls=0,available=false
  const execute=Object.assign(()=>{},{
    context:async()=>{if(!available)throw Error('context unavailable');return {}}
  })
  const open=()=>horizon({file:path,epoch:()=>3,workers:{},durable:true,execute,
    agent:{experience:()=>[]},decide:async()=>{calls++;return {action:'wait',nextMinutes:60,reason:'等待',milestones:[]}}})
  const first=open()
  const {taskId}=first.command({operation:'start',goal:original,authorization:original,workSpace:['personal']},{key:'isolated',utterance:original})
  await first.tick()
  const current=()=>JSON.parse(stateText(path)).rows[0]
  assert.equal(current().used,0)
  assert.equal(current().errors,0)
  assert.equal(calls,0)
  assert.match(first.change(taskId,current().version,'pause',''),/暂停/)
  first.close()
  available=true
  const second=open()
  await second.tick()
  assert.equal(calls,0)
  assert.match(second.change(taskId,current().version,'resume',''),/恢复/)
  await second.flush(()=>true)
  await second.tick()
  assert.equal(current().id,taskId)
  assert.equal(current().errors,0)
  assert.equal(calls,1)
  second.close()
})
