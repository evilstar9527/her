import '../scripts/test-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {writeFileSync} from 'node:fs'
import {EventEmitter} from 'node:events'
import {DatabaseSync} from 'node:sqlite'
import {STATE_DIR} from '../src/infrastructure/config.mjs'
import {migrate,trends,saveStateText,stateText,priorDelivery,recordContext} from '../src/infrastructure/storage/state.mjs'
import {companionCore} from '../src/core/mobile.mjs'
import {isolatedWorkers} from '../src/tasks/supervisor.mjs'

test('receipt transition and dialog rollback atomically, metrics deduplicate frames',()=>{
  migrate()
  const file=join(STATE_DIR,'voice/task-dialog.json')
  const db=new DatabaseSync(join(STATE_DIR,'storage/companion.sqlite'))
  const turn={key:'sensitive-identifier',at:Date.now(),delivery:'unknown'}
  const save=()=>saveStateText(file,JSON.stringify({epoch:1,rows:[{id:'task',turns:[turn]}]}))
  assert.ok(save())
  db.exec("CREATE TRIGGER inject BEFORE UPDATE ON deliveries BEGIN SELECT RAISE(ABORT,'injected'); END")
  turn.delivery='sent'
  assert.throws(save,/injected/)
  assert.equal(priorDelivery(file,1,'task',turn.key),'unknown')
  assert.equal(JSON.parse(stateText(file)).rows[0].turns[0].delivery,'unknown')
  db.exec('DROP TRIGGER inject')
  turn.delivery='consumed';turn.observedAt=turn.at+35
  save()
  assert.equal(priorDelivery(file,2,'task',turn.key),undefined)
  assert.equal(priorDelivery(file,1,'other',turn.key),undefined)
  assert.equal(trends(STATE_DIR).delivery[0].echoMs,35)
  assert.ok(!JSON.stringify(db.prepare('select * from deliveries').all()).includes(turn.key))
  for(let i=0;i<2;i++)recordContext('model',{input_tokens:100,cached_input_tokens:50},null,'same')
  migrate()
  const row=trends(STATE_DIR).tokens[0]
  assert.equal(row.samples,1);assert.equal(row.hit,50)
  db.close()
})
test('disconnect, stale reports, forged fields and late packets never report a healthy display',t=>{
  let now=50000
  const core=companionCore({},{cancel(){}},undefined,()=>now)
  t.after(()=>core.close())
  const socket=()=>Object.assign(new EventEmitter(),{readyState:1,send(){},terminate(){}})
  const a=socket(),b=socket()
  core.bind(a)
  const send=display=>a.emit('message',JSON.stringify({capabilities:{display,actions:true,power:true,inbox:false}}))
  send(1);assert.equal(core.phoneStatus().display,undefined)
  send(true);assert.equal(core.phoneStatus().display,true)
  now+=136000;assert.equal(core.phoneStatus().display,undefined)
  send(false);assert.equal(core.phoneStatus().display,false)
  core.bind(b);send(true);assert.equal(core.phoneStatus().display,undefined)
  b.emit('close');assert.equal(core.phoneStatus().online,false)
})
test('isolated persistent lanes reject obsolete replies and replace a crashed child without replay',async t=>{
  const entry=join(STATE_DIR,'fixture.mjs')
  writeFileSync(entry,`process.on('message',({seq,method})=>{
    if(method==='review')process.exit(1)
    process.send({seq:seq-1,value:'obsolete'})
    process.send({seq,value:process.pid})
  })`)
  const workers=isolatedWorkers({entry,idleMs:5000,limit:1,timeout:3000})
  t.after(()=>workers.close())
  const id=await workers.decide({},[])
  assert.ok(Number.isInteger(id))
  assert.equal(await workers.decide({},[]),id)
  const memory=await workers.reflect('record')
  assert.notEqual(memory,await workers.summary('summary'))
  await assert.rejects(workers.review({}),/exited/)
  assert.notEqual(await workers.decide({},[]),id)
  assert.equal(await workers.reflect('record'),memory)
})
test('response measurements and handoff health never count empty history as successful',async()=>{
  const {recordResponse,responseWindow}=await import('../src/infrastructure/storage/state.mjs')
  const {handoffHealth}=await import('../src/infrastructure/observability/system.mjs')
  migrate()
  assert.equal(responseWindow(STATE_DIR).total,0)
  recordResponse(true,56);recordResponse(false,98)
  assert.deepEqual(responseWindow(STATE_DIR),{ok:1,total:2,p95:56})
  saveStateText(join(STATE_DIR,'chat/state.json'),JSON.stringify({threads:{
    a:{status:'open',partialFail:{count:5}},b:{status:'closed',handoffFailed:true},
    c:{status:'closed',handoffDone:true,partialFail:{count:2}}
  }}))
  assert.deepEqual(handoffHealth(STATE_DIR),{pending:1,failed:1})
})
