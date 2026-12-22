import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {STATE_DIR} from '../src/infrastructure/config.mjs'
import {coordinator} from '../src/core/nodes/coordinator.mjs'
import {workspacePolicy} from '../src/tasks/projects.mjs'
import {resumeRoute} from '../src/tasks/run-session.mjs'
import {runtimeHealth} from '../src/tasks/health.mjs'
import {supervisor} from '../src/tasks/supervisor.mjs'
import {agentRuntime} from '../src/tasks/runtime.mjs'
import {taskDialog} from '../src/tasks/dialog.mjs'

const request={area:'lab',engine:'claude',preferred:'a',maxMs:3000}
const routes=['a','b'].map(device=>({...request,device}))
test('只在首次派发前切换健康设备，排队任务共享三槽，结果不明不重投',async()=>{
  const pool=coordinator(),calls=[],seen=[]
  let active=0,peak=0
  pool.configure({routes,prepare:async d=>{seen.push(d);if(d==='a')throw Error();return d},
    start(d,m,emit){
      assert.equal(d,'b')
      calls.push(m.id)
      peak=Math.max(peak,++active)
      setImmediate(()=>{active--;emit({type:'done',code:1})})
    }})
  const results=await Promise.all(Array.from({length:60},()=>pool.run(request).promise))
  assert.equal(peak,3)
  assert.equal(calls.length,60)
  assert.equal(new Set(calls).size,60)
  assert.ok(results.every(x=>x.uncertain))
  seen.length=0
  for(const opts of [{resume:crypto.randomUUID()},{goal:'a',choose:async()=>({device:'a',strict:true})}]){
    const job=pool.run({...request,...opts})
    await new Promise(r=>setImmediate(r))
    job.stop()
    await job.promise
  }
  assert.deepEqual(seen,['a','a'])
})
test('重启后按原编号接回，停止请求等终态确认',async()=>{
  const pool=coordinator(),attach={...request,id:crypto.randomUUID(),device:'b',stopRequested:true}
  let stops=0
  pool.configure({routes,prepare:async d=>d,start(d,m,emit){
    assert.equal(m.attach,true)
    assert.equal(m.prompt,undefined)
    assert.equal(m.id,attach.id)
    return {stop(){stops++;setImmediate(()=>emit({type:'done',stopped:true}))}}
  }})
  assert.equal((await pool.run({...attach,attach}).promise).stopReason,'stopped')
  assert.equal(stops,1)
})
test('工作区可扩展，显式跨同引擎工作区不沿用写入会话',()=>{
  const p=workspacePolicy({lab:{description:'实验',engine:'claude'}})
  assert.equal(p.placement(['lab'],'claude').area,'lab')
  const t={route:'codex',sessionId:'old',executionArea:'personal',device:'mac'}
  assert.ok(resumeRoute({workSpace:['studio'],text:'继续'},t))
  assert.equal(t.sessionId,null)
  assert.equal(t.device,undefined)
})
import {queueMessageId} from '../src/tasks/session-adapter/flight.mjs'
test('后台查回显只核对原消息，拒绝或已送达都不自动重发，不当成目标完成',async()=>{
  const dir=mkdtempSync(join(STATE_DIR,'echo-')),file=join(dir,'dialog.json')
  const agent=agentRuntime({file:join(dir,'ledger.json')})
  const events=[],id='codex:abc'
  let calls=0,key
  const make=()=>taskDialog({file,agent,lookup:async()=>({task:{id,readOnly:true},runs:[]}),
    stream:{page:async()=>({events,total:events.length,controls:['add']}),apply:async()=>++calls===1?'queued':{delivery:'rejected',receipt:'未发送'}}})
  const send=async text=>{
    const d=make(),{revision}=await d.detail(id)
    return d.send(id,{text,action:'direct',key:key=crypto.randomUUID(),revision})
  }
  await send('继续')
  events.push({role:'user',uid:'new',text:'继续',clientId:queueMessageId(key),ts:Date.now()})
  const d=make()
  await d.recover(Date.now()+10000)
  assert.equal(d.receipts()[0].delivery,'consumed')
  await send('补充')
  const next=make()
  await next.recover(Date.now()+20000)
  agent.reconcileReceipts({sessions:next.receipts()})
  const health=runtimeHealth(agent.snapshot())
  assert.equal(calls,2)
  assert.equal(health.delivery.consumed,1)
  assert.equal(health.delivery.rejected,1)
  assert.equal(health.completion.samples,0)
})
test('目标耗时按逻辑目标聚合，不按步骤累计',()=>{
  const rows=[10,20,90].map((endedAt,i)=>({tool:'work',goalId:i?'b':'a',at:1,endedAt,status:'completed'}))
  assert.deepEqual(runtimeHealth(rows,100).completion,{samples:2,p50Ms:9,p95Ms:89})
})
test('后台子进程超载拒绝，关闭释放排队和在途请求',async()=>{
  const entry=join(mkdtempSync(join(STATE_DIR,'workers-')),'worker.mjs')
  writeFileSync(entry,"process.on('message',()=>{})")
  const workers=supervisor({entry})
  const pending=Array.from({length:18},()=>assert.rejects(workers.classify([]),/closed/))
  await assert.rejects(workers.reflect('test'),/unavailable/)
  workers.close()
  await Promise.all(pending)
})
