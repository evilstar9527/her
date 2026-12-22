import '../scripts/test-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {mkdtempSync,readFileSync} from 'node:fs'
import {stability} from '../src/infrastructure/observability/stability.mjs'
import {sessionCapabilities} from '../src/core/nodes/session-provider.mjs'
import {directory} from '../src/core/nodes/directory.mjs'
import {migrate,recordResponse,outcomeWindows} from '../src/infrastructure/storage/state.mjs'
test('UTC rolling windows survive restart and expire inactive days without inventing success',()=>{
  let t=1797900000000
  const dir=mkdtempSync('/tmp/companion-metrics-')
  const open=()=>stability('services',{dir,clock:()=>t})
  const m=open()
  m.count('samples')
  for(let i=0;i<20;i++)m.duration('ack',i===19?400:19)
  m.flush()
  const n=open()
  assert.deepEqual(n.report()[0].times.ack,{n:20,p95Upper:25})
  t+=7*86400000
  assert.equal(n.report()[0].counts.samples,undefined)
  assert.equal(n.report()[1].counts.samples,1)
  t+=23*86400000
  assert.deepEqual(n.report()[1].counts,{})
  assert.ok(readFileSync(join(dir,'services-stability.json')).length<512)
})
test('observed outcomes preserve empty denominators and failed requests',()=>{
  migrate()
  assert.equal(outcomeWindows()[0].chat.total,0)
  recordResponse(true,99);recordResponse(false,999)
  for(const w of outcomeWindows()){
    assert.equal(w.chat.total,2)
    assert.equal(w.chat.ok,1)
    assert.equal(w.delivery.total,0)
  }
})
test('no append from a missing consumer, stale controls, or an offline session',()=>{
  const stream={controls:['queue','add','pause','redirect'],consumer:'present'}
  assert.equal(sessionCapabilities({...stream,busy:true}).execution,'queued')
  for(const state of ['missing','unavailable','unknown'])assert.equal(sessionCapabilities({...stream,consumer:state}).append,null)
  for(const flag of ['missing','stale','unavailable']){
    const c=sessionCapabilities({...stream,[flag]:true})
    assert.ok(!c.readable&&!c.append&&!c.stop&&!c.interrupt)
  }
  assert.equal(sessionCapabilities({controls:['add'],channel:'claude-channel',claudeConsumer:'missing'}).append,null)
  assert.equal(sessionCapabilities({controls:['add'],channel:'claude-channel',claudeConsumer:'registered'}).append,'add')
})
test('recent foreground evidence cannot cross a reconnect or be refreshed by a background read',async()=>{
  let t=100000,g=0
  const id='codex:aaaaaaaaaaaa'
  const d=directory({status:()=>[{role:'mac',sessions:true,agent:{ready:true,last:t,reconnects:g}}],
    call:async(_,q)=>q.operation==='discover'?{items:[{id,project:[],workSpace:[],title:'fixture',agent:'Codex',repository:'test'}]}:{events:[],controls:[]}}, {now:()=>t})
  const read=()=>d.status()[0].capabilities.read
  await d.discover()
  assert.equal(read(),'unknown')
  await d.page(id)
  assert.equal(read(),'verified')
  g++
  assert.equal(read(),'unknown')
  await d.page(id,undefined,undefined,true)
  assert.equal(read(),'unknown')
  await d.page(id)
  t+=31000
  assert.equal(read(),'unknown')
})
