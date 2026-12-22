// Run only inside the isolated restore directory. No credential files are
// extracted, no existing PID is signalled and no live plan can be dispatched.
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {mkdirSync,writeFileSync,realpathSync} from 'node:fs'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import assert from 'node:assert/strict'
import {request,split} from '../../src/infrastructure/wire.mjs'
import {taskLedger} from '../../src/tasks/ledger.mjs'
import {agentRuntime} from '../../src/tasks/runtime.mjs'
import {privateRuntime} from '../../src/core/runtime.mjs'
import {conversation} from '../../src/core/conversation.mjs'
import {memoryDocument,migrate,memoryVersion} from '../../src/infrastructure/storage/state.mjs'
const {HER_SOCKET_ROOT:root,HER_EDGE_DIR:auth,HER_HOME:home}=process.env
assert.ok(split&&process.env.HER_REHEARSAL==='1'&&process.env.HER_OFFLINE==='1')
assert.ok(realpathSync(home).startsWith(realpathSync(root)+'/'))
mkdirSync(auth,{mode:0o700})
writeFileSync(join(auth,'direct.json'),JSON.stringify({test:{target:'offline',area:'personal',cwd:root,engines:['codex']}}))
for(const role of ['memory','conversation','execution','devices'])mkdirSync(join(root,'her-'+role),{mode:0o700})
const children=new Set()
async function start(role){
  const child=spawn(process.execPath,['src/core/services/main.mjs',role],{env:{...process.env,HER_SERVICES:'0'},stdio:'ignore'})
  children.add(child)
  for(let i=0;i<100;i++){
    const status=await request(role,'status',[],{ms:400}).catch(()=>null)
    if(status?.pid===child.pid)return child
    if(child.exitCode!==null)break
    await wait(50)
  }
  throw Error('failed to start '+role)
}
async function stop(p){
  if(p.exitCode===null&&!p.signalCode){
    const done=once(p,'exit')
    p.kill()
    await done
  }
  children.delete(p)
}
migrate()
process.env.HER_SERVICE_ROLE='conversation'
const before=memoryDocument()
const version=memoryVersion()
let runtime
try{
  let x=await start('execution'),m=await start('memory'),d=await start('devices')
  const verifyDevices=async()=>{
    const details=await request('devices','deviceReport')
    assert.ok(details.devices.some(x=>x.role==='test'))
    assert.ok(Array.isArray(details.deliveries))
    assert.equal(await request('devices','deviceProbe',['unknown']),false)
    const page=await request('devices','directory',[before.value.fence??0,'discover',[{browse:true,paired:true}]])
    assert.deepEqual(page.items,[])
    await assert.rejects(request('devices','directory',[-1,'discover',[{}]]),/denied/)
    await assert.rejects(request('devices','directory',[(before.value.fence??0)+1,'discover',[{}]]),/stale/)
  }
  await verifyDevices()
  await request('memory','planContext',[{purpose:'plan',workSpace:['personal'],query:''},[]],{ms:5000})
  await assert.rejects(request('memory','planContext',[{purpose:'plan',workSpace:['work'],query:''},[]]),/denied/)
  assert.deepEqual(memoryVersion(),version)
  runtime=privateRuntime()
  assert.equal((await request('conversation','status')).attached,false)
  await assert.rejects(request('conversation','issue'),/unavailable/)
  const adapter=runtime.execution.onStart()
  const status=await request('conversation','status')
  assert.equal(status.attached,true)
  assert.equal(status.active,false)
  assert.ok(adapter?.memory.horizon)
  assert.equal(await request('conversation','ready'),true)
  const local=conversation({answer:async()=> 'OK'})
  for(const role of ['execution','memory','devices']){
    await stop(role==='execution'?x:role==='devices'?d:m)
    assert.equal(await local.chat('probe-'+role,'你好'),'OK')
    assert.equal(await request('conversation','ready'),true)
    if(role==='execution'){
      assert.equal((await request('memory','status')).pid,m.pid)
      x=await start(role)
      await verifyDevices()
    }else if(role==='devices'){
      assert.equal((await request('execution','status')).pid,x.pid)
      d=await start(role)
      await verifyDevices()
    }else{
      assert.equal((await request('execution','status')).pid,x.pid)
      m=await start(role)
    }
  }
  assert.ok(JSON.stringify(before.value.notes)===JSON.stringify(memoryDocument().value.notes))
  await Promise.all([x,m,d].map(stop))
  assert.equal(await local.chat('all-offline','你好'),'OK')
  assert.equal(await request('conversation','ready'),true)
  // Real restored ledger, synthetic task only, after all workers are stopped.
  const file=join(home,'private/runtime.json')
  const id='rehearsal-'+process.pid
  process.env.HER_SERVICE_ROLE='execution'
  const ledger=taskLedger(file)
  const epoch=()=>version.fence
  const agent=agentRuntime({ledger,file,epoch})
  process.env.HER_SERVICE_ROLE='conversation'
  const front=taskLedger(file)
  front.commit([...front.initial,{goalId:id,stepId:id,executor:'plan',tool:'plan',taskId:id,runId:id,
    epoch:epoch(),at:Date.now(),status:'pending',deadline:Date.now()+60000}])
  process.env.HER_SERVICE_ROLE='execution'
  ledger.drain()
  agent.settle('plan',id,'completed',id)
  assert.ok(agent.checkpointReady())
  const fresh=taskLedger(file)
  assert.equal(fresh.initial.find(x=>x.stepId===id)?.status,'completed')
  assert.equal(fresh.audit(fresh.initial).drift,0)
  process.env.HER_SERVICE_ROLE='conversation'
  assert.deepEqual(memoryVersion(),version)
  console.log('Four-service restore, sibling restarts, chat and cross-service receipt restart OK')
}finally{
  runtime?.execution.onShutdown()
  await Promise.all([...children].map(stop))
}
