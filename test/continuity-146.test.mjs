import '../scripts/test-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {mkdtempSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {taskDialog} from '../src/tasks/dialog.mjs'
import {queueMessageId} from '../src/tasks/session-adapter/flight.mjs'
import {activateDesktop} from '../src/core/nodes/codex-control.mjs'
import {allowed,validPortHint} from '../scripts/cloud/mac-agent.mjs'
import {directory} from '../src/core/nodes/directory.mjs'
import {noteQuality} from '../src/memory/service.mjs'
const id='codex:123456789012',key='test-queue-observe-146',binding='b'.repeat(64)
const file=()=>join(mkdtempSync(join(tmpdir(),'queue146-')),'dialog.json')
const lookup=async()=>({task:{id,readOnly:true},runs:[]})
for(const phase of ['running',undefined])test('late phase recovery '+phase+' after restart, offline and page rotation',async()=>{
  let sends=0,events=[],checks=0,round='r1',terminal='completed'
  const f=file()
  const make=()=>taskDialog({file:f,lookup,stream:{
    page:async()=>({controls:['queue'],busy:false,events}),
    apply:async()=>{sends++;return {delivery:'queued'}},
    queueCheck:async(target,k,cancel,bg)=>{
      assert.deepEqual([target,k,cancel,bg],[id,key,false,true])
      checks++
      return {state:'echo',uid:'first',round,phase:terminal}
    }
  }})
  let d=make()
  await d.send(id,{action:'queue',key,text:'fixture',revision:(await d.detail(id)).revision},{compact:true})
  const first={role:'user',text:'fixture',uid:'first',clientId:queueMessageId(key),ts:Date.now(),round,phase}
  events=[first]
  assert.equal((await d.detail(id)).turns[0].delivery,'consumed')
  const seen=d.traces(id)[0].echo
  d.close()
  d=make()
  first.phase='completed'
  if(phase){
    events=Array.from({length:35},(_,i)=>({uid:String(i),role:'assistant',ts:Date.now(),text:'...'}))
    round='other'
    const later=Date.now()+3*86400000
    await d.recover(later)
    assert.equal((await d.detail(id)).turns[0].phase,'running')
    round='r1'
    await d.recover(later+1800001)
    assert.equal(checks,2)
  }
  assert.equal((await d.detail(id)).turns[0].phase,'completed')
  assert.equal(d.traces(id)[0].echo,seen)
  assert.equal(d.progress().taken,1)
  assert.equal(sends,1)
  d.close()
})
test('paired activation requires matching live revision, never sends text',async()=>{
  let opens=0
  const d=taskDialog({file:file(),lookup,stream:{page:async()=>({events:[],binding,activatable:true,controls:[]}),
    activate:async(t,b)=>{opens++;assert.deepEqual([t,b],[id,binding]);return {state:'ready'}}}})
  const body={action:'activate',revision:(await d.detail(id)).revision}
  const submit=b=>d.send(id,b,{compact:true})
  assert.equal((await submit({...body,text:'no'})).code,409)
  assert.equal((await submit({...body,revision:'old'})).code,409)
  assert.equal((await submit(body)).code,200)
  assert.equal(opens,1)
  assert.deepEqual(d.traces(id),[])
  d.close()
})
test('a parked queue, unavailable desktop, stale request or invalid identity cannot launch',async()=>{
  let opens=0
  const req={operation:'activate',id,binding,deadline:Date.now()+6500}
  assert.ok(allowed(req))
  assert.ok(!allowed({...req,text:'unexpected'}))
  assert.ok(!allowed({...req,id:'claude:123456789012'}))
  const input={sid:'a'.repeat(36),deadline:req.deadline,receiver:()=> 'missing',command:bin=>{
    if(bin==='/bin/ps')return '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT'
    opens++
  },rpc:async fn=>fn({req:async()=>({data:[{}]})})}
  assert.equal((await activateDesktop(input)).state,'pending')
  assert.equal((await activateDesktop({...input,command:()=>''})).state,'closed')
  assert.equal((await activateDesktop({...input,deadline:1})).state,'unconfirmed')
  assert.equal(opens,0)
})
test('reported sleep, network loss and live lock are separate states',()=>{
  const now=Date.now(),agent={ready:true,last:now,power:'locked',powerAt:now,checkedAt:now-1}
  const d=directory({status:()=>[{role:'mac',agent,screenAt:now-1}]},{now:()=>now})
  assert.equal(d.status()[0].availability,'locked')
  agent.ready=false;agent.failedAt=now
  assert.equal(d.status()[0].availability,'unreachable')
  agent.power='sleep'
  assert.equal(d.status()[0].availability,'sleep')
  agent.powerAt-=86400000
  assert.equal(d.status()[0].availability,'unreachable')
})
test('port relay accepts only fresh numeric hints and explicit disable',()=>{
  const at=Date.now()
  for(const port of [0,40059])assert.ok(validPortHint({port,at},at))
  for(const port of [22,65536,'40059',-1])assert.ok(!validPortHint({port,at},at))
  assert.ok(!validPortHint({port:40059,at},at+1200001))
})
test('correction and pinned-note audit does not mutate historical facts',()=>{
  const notes=[{quote:'旧偏好',outdated:true},{quote:'新偏好',pinned:true},{quote:'新偏好'}]
  const before=JSON.stringify(notes)
  assert.deepEqual(noteQuality(notes,{a:[{text:'旧偏好'}]}),{distinct:1,empty:0,repeated:1,pinned:1,reappeared:0})
  assert.equal(JSON.stringify(notes),before)
})
