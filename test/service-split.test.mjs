import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {mkdirSync,mkdtempSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {spawn} from 'node:child_process'
import {setTimeout as wait} from 'node:timers/promises'
import {STATE_DIR,BRAIN} from '../src/infrastructure/config.mjs'
import {saveStateText,commitMemory,memoryDocument,migrate} from '../src/infrastructure/storage/state.mjs'
import {planBridge} from '../src/conversation/plans.mjs'
import {planService} from '../src/execution/plans.mjs'
import {listen,request} from '../src/infrastructure/wire.mjs'
import {remoteRun,remoteGateway} from '../src/core/services/remote.mjs'
import {privateMemory} from '../src/memory/store.mjs'
import {taskHub} from '../src/tasks/hub.mjs'
import {agentRuntime} from '../src/tasks/runtime.mjs'
import {conversation} from '../src/core/conversation.mjs'
import {changedFields} from '../src/memory/projection.mjs'
const root=process.env.HER_SOCKET_ROOT=mkdtempSync('/tmp/her-rpc-')
for(const name of ['memory','conversation','execution','probe'])mkdirSync(join(root,'her-'+name),{mode:0o700})
const dir=join(STATE_DIR,'private')
mkdirSync(dir,{recursive:true})
const file=join(dir,'memory.json')
migrate()
saveStateText(file,JSON.stringify({next:1,notes:[],cursor:null}))
const eventually=async test=>{
  for(let i=0;i<150;i++){
    if(await test())return
    await wait(30)
  }
  assert.fail('service not ready')
}
test('private framed IPC forwards events, immediate controls, cancellation and no error payload',async t=>{
  let cancelled=false
  const server=listen('probe',{
    stream:([x],{event,control})=>new Promise(resolve=>{event(x);control(resolve)}),
    hang:(_,{signal})=>new Promise(resolve=>signal.addEventListener('abort',()=>{cancelled=true;resolve()})),
    error:()=>{throw Error('private text')}
  })
  t.after(()=>server.close())
  await once(server.server,'listening')
  const events=[]
  assert.equal(await request('probe','stream',['早安\n世界'],{event:x=>events.push(x),connected:f=>f('stop')}),'stop')
  assert.deepEqual(events,['早安\n世界'])
  await assert.rejects(request('probe','error'),/^Error: service failed$/)
  await assert.rejects(request('probe','hang',[],{ms:80}),/timeout/)
  await eventually(()=>cancelled)
})
test('foreground edits fence stale consolidation, unrelated edits merge, restart resumes exactly once',async()=>{
  const turns=[{at:Date.now(),user:'我喜欢安静的空间',id:'sample',reply:'知道了'}]
  const ask=Promise.withResolvers()
  const memory=privateMemory({dir,root:BRAIN,turns,parse:()=>ask.promise,background:true})
  const pending=memory.reflect(Date.now())
  const current=memoryDocument()
  commitMemory(current.revision,{...current.value,edited:1})
  ask.resolve({notes:[{n:1,quote:turns[0].user}]})
  await assert.rejects(pending,/conflict/)
  assert.equal(memoryDocument().value.cursor,null)
  assert.equal(memoryDocument().value.edited,1)
  let count=0
  for(let i=0;i<2;i++){
    const next=privateMemory({dir,root:BRAIN,turns,parse:async()=>{count++;return {notes:[{n:1,quote:turns[0].user}]}},background:true})
    await next.reflect(Date.now())
  }
  assert.equal(count,1)
  assert.equal(memoryDocument().value.notes.length,1)
  assert.deepEqual(changedFields({x:1,y:1},{x:1,y:2},{x:2,y:1}),{x:2,y:2})
  assert.throws(()=>changedFields({x:1},{x:2},{x:3}),/conflict/)
  assert.throws(()=>changedFields({},{},{fence:1}),/epoch/)
})
test('execution disconnect resumes strictly after last event without another prompt',async()=>{
  const attempts=[],events=[],end=Promise.withResolvers()
  remoteRun({id:'run',prompt:'never resend',system:'hidden',timeout:5000},msg=>{
    if(msg.type==='event')events.push(msg.line)
    if(msg.type==='done')end.resolve()
  },async(_,op,[payload],io)=>{
    attempts.push(payload)
    io.event({type:'event',seq:attempts.length,line:String(attempts.length)})
    if(attempts.length===1)throw Error('disconnected')
    return {type:'done',code:0}
  })
  await Promise.race([end.promise,wait(1800)])
  assert.deepEqual(events,['1','2'])
  assert.equal(attempts[1].offset,1)
  assert.ok(attempts[1].attach)
  assert.equal(attempts[1].prompt,undefined)
  assert.equal(attempts[1].system,undefined)
})
test('execution schedules and verifies reads without a conversation endpoint',async t=>{
  let calls=0
  const agent=agentRuntime({file:join(dir,'runtime.json'),epoch:()=>0})
  const memory={agent,memoryEpoch:()=>0,taskObserve:()=>[]}
  const hub=taskHub({memory,core:{snapshot:()=>({active:[],recent:[]})},clients:{folo:async()=>({count:++calls})}})
  const bridge=memory.horizon=planBridge({agent,epoch:()=>0,execute:hub.execute})
  const steps=[{action:'read',reason:'获取数据',milestones:['读取'],request:{tool:'folo',operation:'unread.count',workSpace:['personal'],goal:'读未读数',context:''}}]
  const svc=planService({decide:async()=>steps.shift()??{action:'wait',nextMinutes:60,reason:'稍后继续',milestones:[]}},{agent,context:async()=>({}),clients:{folo:async()=>({count:++calls})}})
  const socket=listen('execution',svc.methods)
  t.after(()=>{socket.close();bridge.close();svc.close()})
  await once(socket.server,'listening')
  const original='每天查看未读数'
  const result=await bridge.command({operation:'start',goal:original,authorization:original,workSpace:['personal']},{key:'plan-key',utterance:original})
  // A running child also appears as one stage. Wait for its durable receipt
  // before capturing the version used by the pause and stale-resume checks.
  await eventually(()=>calls===1&&bridge.detail(result.taskId)?.plan.stages[0]?.status==='completed')
  assert.equal(bridge.detail(result.taskId).plan.stages.length,1)
  const version=bridge.detail(result.taskId).version
  assert.match(await bridge.change(result.taskId,version,'pause',''),/暂停/)
  assert.match(await bridge.change(result.taskId,version,'resume',''),/已变化/)
  assert.equal(calls,1)
})
test('real service processes restart independently while conversation stays available',async t=>{
  const auth=join(root,'auth')
  mkdirSync(auth)
  writeFileSync(join(auth,'direct.json'),JSON.stringify({test:{area:'personal',target:'fixture',engines:['codex'],cwd:'/tmp'}}))
  const chat=conversation({dir,root:BRAIN,answer:async()=> '在线'})
  async function boot(name){
    const child=spawn(process.execPath,['src/core/services/main.mjs',name],{env:{...process.env,HER_EDGE_DIR:auth},stdio:'ignore'})
    t.after(()=>{if(!child.killed)child.kill()})
    await eventually(()=>request(name,'status',[],{ms:300}).then(s=>s.pid===child.pid,()=>false))
    return child
  }
  const m=await boot('memory'),x=await boot('execution')
  async function stop(child){
    const exit=once(child,'exit')
    child.kill()
    await exit
  }
  await stop(x)
  assert.equal((await request('memory','status')).pid,m.pid)
  assert.equal((await remoteGateway({health:new Map()}).call('device',{operation:'execute'})).delivery,'rejected')
  assert.equal(await chat.chat('offline-execution','早上好'),'在线')
  const next=await boot('execution')
  await stop(m)
  assert.equal((await request('execution','status')).pid,next.pid)
  assert.equal(await chat.chat('offline-memory','晚上好'),'在线')
  await boot('memory')
})

test('paused plan retains a durable read withdrawal through a lost acknowledgement and restart',async()=>{
  const {horizon}=await import('../src/tasks/horizon.mjs')
  const file=join(dir,'plans.json')
  const p={id:'plan:123456789012345678901234',state:'running',epoch:0,version:7,amendments:[],history:[],log:[],
    child:{key:'read-7',request:{tool:'folo',operation:'unread.count'}}}
  saveStateText(file,JSON.stringify({rows:[p]}))
  const open=()=>horizon({file,durable:true,agent:{snapshot:()=>[]},workers:{}})
  const first=open()
  assert.match(first.change(p.id,7,'pause',''),/取消待确认/)
  await assert.rejects(first.flush(async()=>{throw Error('offline')}))
  first.close()
  const {stateText}=await import('../src/infrastructure/storage/state.mjs')
  const row=()=>JSON.parse(stateText(file)).rows[0]
  assert.deepEqual(row().withdraw,['read-7'])
  const second=open()
  await second.flush(async()=>false)
  assert.ok(row().notify)
  await second.flush(async(id,v)=>id===p.id&&v===8)
  await second.flush(assert.fail)
  assert.equal(row().withdraw,undefined)
  assert.equal(row().state,'paused')
  second.close()
})

test('recovery excludes withdrawn and future reads without blocking unrelated work',async()=>{
  const {recoveryBatch}=await import('../src/execution/plans.mjs')
  const {digest}=await import('../src/tasks/goals.mjs')
  const rows=['old','other','future'].map((key,i)=>({goalId:digest(key),status:'pending',retryAt:100+i}))
  assert.deepEqual(recoveryBatch(rows,[{withdraw:['old']}],101),[digest('other')])
})
