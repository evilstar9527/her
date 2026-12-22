import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {readFileSync,mkdirSync,writeFileSync} from 'node:fs'
import {DatabaseSync} from 'node:sqlite'
import {randomUUID} from 'node:crypto'
import {STATE_DIR,BRAIN} from '../src/infrastructure/config.mjs'
import {migrate,saveDialogRow,saveStateText,stateText,trends,recordContext} from '../src/infrastructure/storage/state.mjs'
import {handoff} from '../src/memory/work-context.mjs'
import {auditHandoffs,trackHandoff,appendTurns,detachHandoff,drainHandoffs,remaining} from '../src/tasks/handoff-queue.mjs'
import {circuit} from '../src/infrastructure/models/breaker.mjs'
import {isolatedWorkers} from '../src/tasks/supervisor.mjs'
test('overflow, reopen and restart preserve only uncommitted messages until durable handoff',async()=>{
  const t={route:'codex',sessionId:'old',key:'x'}
  for(let i=0;i<100;i++)appendTurns(t,[{ts:new Date(i+1000).toISOString(),text:String(i),kind:'user'}])
  assert.equal(t.routeTurns.length,60)
  assert.equal(remaining(t).length,100)
  t.handoffProgress={sid:'old',end:new Date(1010).toISOString()}
  detachHandoff(t)
  t.sessionId='new';t.routeTurns=[]
  const d={save(){},now:()=>0,handoffs:new Map(),handoffFn:async()=>{throw Error('offline')}}
  await drainHandoffs(d,t)
  const restored=structuredClone(t)
  assert.equal(restored.deferredHandoffs[0].routeTurns[0].text,'11')
  let called=0
  d.now=()=>700000
  d.handoffFn=async job=>{called++;assert.equal(job.sessionId,'old');return {summary:'ok'}}
  await Promise.all([drainHandoffs(d,restored),drainHandoffs(d,restored)])
  assert.equal(restored.deferredHandoffs.length,0)
  assert.equal(called,1)
})
test('long handoff reads middle and resumes after failed second segment without rewriting first',async()=>{
  const seen=[]
  const data={sessionId:'long-session',routeTurns:[{kind:'user',text:'a'.repeat(16000)+'MIDDLE'+'b'.repeat(16000),ts:new Date().toISOString()}]}
  const askFn=async text=>{
    seen.push(text)
    if(seen.length===2)throw Error('provider')
    return '- durable '+seen.length
  }
  await assert.rejects(handoff(data,{root:BRAIN,askFn}),/provider/)
  const result=await handoff(data,{root:BRAIN,askFn})
  assert.ok(result.summary)
  const topic={}
  trackHandoff(topic,result)
  assert.equal(auditHandoffs(topic,BRAIN),false)
  assert.equal(auditHandoffs(topic,join(BRAIN,'absent')),true)
  assert.equal(topic.missingHandoffs,1)
  assert.equal(seen.filter(x=>x.includes('a'.repeat(10000))).length,1)
  assert.ok(seen.some(x=>x.includes('MIDDLE')))
  assert.equal((await handoff(data,{root:BRAIN,askFn})).reused,true)
})
test('live holder stays exclusive and dead lease is reclaimed exactly once',async()=>{
  const source=readFileSync(new URL('../src/core/nodes/ssh-session-worker.mjs',import.meta.url),'utf8')
  const {controlLease}=await import('data:text/javascript,'+encodeURIComponent("import fs from 'node:fs';import path from 'node:path';import crypto from 'node:crypto';"+source+'\nexport {controlLease}'))
  const lock=join(STATE_DIR,'lease')
  mkdirSync(join(lock,'2147483646-'+randomUUID()),{recursive:true})
  const done=controlLease(lock)
  assert.equal(typeof done,'function')
  assert.equal(controlLease(lock),undefined)
  done()
  const next=controlLease(lock)
  done()
  assert.equal(controlLease(lock),undefined)
  next()
})
test('cooldown excludes cancellations, permits one recovery probe, separates models',async()=>{
  let t=0
  const guard=circuit({threshold:1,now:()=>t,cooldown:20})
  await assert.rejects(guard('a',()=>{throw new DOMException('stop','AbortError')}))
  await guard('a',()=>({status:503}))
  await assert.rejects(guard('a',()=>assert.fail()),/cooling/)
  await guard('b',()=>({status:200}))
  t=21
  const gate=Promise.withResolvers()
  const probe=guard('a',()=>gate.promise)
  await assert.rejects(guard('a',()=>assert.fail()),/cooling/)
  gate.resolve({status:200});await probe
  assert.equal(await guard('a',()=>42),42)
})
test('one dialog partition changes, failures roll back receipt and row, scope samples deduplicate',()=>{
  migrate()
  const db=new DatabaseSync(join(STATE_DIR,'storage/companion.sqlite'))
  const file=join(STATE_DIR,'voice/task-dialog.json')
  const doc={epoch:1,rows:['a','b','c'].map(id=>({id,turns:[]}))}
  saveStateText(file,JSON.stringify(doc))
  db.exec("CREATE TRIGGER no_other BEFORE UPDATE ON state_parts WHEN NEW.pos!=2 BEGIN SELECT RAISE(ABORT,'other row'); END")
  const row=doc.rows[1]
  row.turns.push({key:'trace',delivery:'unknown',at:Date.now()})
  assert.ok(saveDialogRow(file,doc,row))
  assert.deepEqual(JSON.parse(stateText(file)),doc)
  db.exec("CREATE TRIGGER disk BEFORE UPDATE ON deliveries BEGIN SELECT RAISE(ABORT,'disk'); END")
  row.turns[0].delivery='sent'
  assert.throws(()=>saveDialogRow(file,doc,row),/disk/)
  assert.equal(JSON.parse(stateText(file)).rows[1].turns[0].delivery,'unknown')
  for(const f of ['one','one','two'])recordContext('codex',{input_tokens:100,cached_input_tokens:70},null,f,{workspace:'personal',run:'private'})
  const w=trends(STATE_DIR).workspaces[0]
  assert.equal(w.perRun,200);assert.equal(w.hit,70);assert.equal(w.runs,1)
  db.exec('DROP TRIGGER no_other')
  const legacy={rows:[{id:'x',turns:[]}]}
  saveStateText(file,JSON.stringify(legacy))
  legacy.rows[0].original='verified'
  assert.ok(saveDialogRow(file,legacy,legacy.rows[0]))
  assert.deepEqual(JSON.parse(stateText(file)),legacy)
  db.close()
})
test('execution crash does not restart memory or replay control',async t=>{
  const entry=join(STATE_DIR,'fault.mjs')
  writeFileSync(entry,"process.on('message',({seq,args})=>args[2]?.operation==='execute'?process.exit(1):process.send({seq,value:process.pid}))")
  const pool=isolatedWorkers({entry,idleMs:10000})
  t.after(()=>pool.close())
  const memory=await pool.summary('x')
  const read=await pool.session({},'device',{operation:'observe'})
  await assert.rejects(pool.session({},'device',{operation:'execute'}),/exited/)
  assert.equal(await pool.summary('x'),memory)
  assert.equal(await pool.session({},'device',{operation:'observe'}),read)
  assert.equal(pool.stats().会话控制.failed,1)
})
test('receipt recovery never promotes an uncertain or rejected write to a background retry',async()=>{
  const {recoveryMode}=await import('../src/tasks/lifecycle.mjs')
  const r={status:'pending',retryAt:1,effect:false}
  assert.equal(recoveryMode(r),'read')
  assert.equal(recoveryMode({...r,delivery:'unknown'}),'observe')
  assert.equal(recoveryMode({...r,delivery:'rejected'}),'manual')
  assert.equal(recoveryMode({...r,delivery:'consumed'}),'done')
  assert.equal(recoveryMode({...r,effect:true}),'attach')
})
