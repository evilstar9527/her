import {queueMessageId} from '../src/tasks/session-adapter/flight.mjs'
import '../scripts/test-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {deviceService} from '../src/devices/directory.mjs'
import {deviceClient} from '../src/devices/client.mjs'
import {gatewaySSH} from '../src/core/nodes/gateway-ssh.mjs'
import {linkHealth} from '../src/core/nodes/link-health.mjs'
import {taskDialog} from '../src/tasks/dialog.mjs'
import {traceId} from '../src/infrastructure/storage/state.mjs'

const id='codex:123456789012',key='test-key-abcdefgh',text='private test content'
const home=()=>mkdtempSync(join(tmpdir(),'devices-'))
function fake(call){
  const root=home()
  writeFileSync(join(root,'direct.json'),JSON.stringify({mac:{area:'personal',target:'local',pulse:true,sessions:true,cwd:'/work',alternates:['tunnel']}}))
  return gatewaySSH(root,async()=>{},()=>{},call)
}
test('directory RPC, receipt and recovered echo use one trace without transcript contents or replays',async t=>{
  let writes=0,fence=17
  const events=[]
  const g=fake(async(m,device,r)=>{
    if(r.operation==='discover')return {items:[{id,title:'test',repository:'demo',project:[],workSpace:[]}],unavailable:[],unchanged:[]}
    if(r.operation==='observe')return {events:events.slice(),controls:['add'],binding:'active',total:events.length}
    if(r.operation==='execute'){
      assert.equal(r.key,key);assert.equal(r.text,text)
      writes++;return 'accepted'
    }
    throw Error('unexpected')
  })
  const svc=deviceService(g,g.call,()=>fence,linkHealth(null))
  const client=deviceClient({status:()=>[{role:'mac',sessions:true}]},{epoch:()=>17,
    call:async(_,method,args,ctx)=>svc.methods[method](JSON.parse(JSON.stringify(args)),ctx)})
  t.after(()=>{client.close();svc.close()})
  const file=join(home(),'turns.json')
  const make=()=>taskDialog({file,stream:client,epoch:()=>17,lookup:async()=>({task:{readOnly:true,id},runs:[]})})
  assert.equal((await client.discover({paired:true})).items.length,1)
  const dialog=make()
  const body={key,revision:(await dialog.detail(id)).revision,clientAt:Date.now(),action:'direct',text}
  const result=await dialog.send(id,body)
  assert.equal(result.data.turns[0].delivery,'sent')
  assert.ok(!result.data.turns[0].trace)
  const first=dialog.traces(id)[0]
  assert.equal(first.id,traceId(17,id,key).slice(0,16))
  for(const name of ['validate','received','dispatch','resolve','ssh','control','ack'])assert.ok(Number.isFinite(first[name]),name)
  assert.ok(!JSON.stringify(first).includes(text))
  events.push({uid:'new',role:'user',text,ts:Date.now(),clientId:queueMessageId(key)})
  const restart=make()
  await restart.send(id,body)
  assert.equal(restart.traces(id)[0].delivery,'consumed')
  assert.ok(restart.traces(id)[0].echo>=first.ack)
  assert.equal(writes,1)
  fence++
  assert.equal((await client.page(id)).unavailable,true)
  assert.equal((await client.apply({task:{id},stream:{}},'add',text,key)).delivery,'unknown')
  assert.equal(writes,1)
})
test('a lost response never resubmits and offline client cannot enable actions',async t=>{
  let n=0
  const client=deviceClient({status:()=>[{role:'mac',online:true,sessions:true}]},{call:async(_,method,args)=>{
    if(args[1]==='apply')n++
    throw Object.assign(Error('lost'),{submitted:true})
  }})
  t.after(client.close)
  assert.equal(client.status()[0].online,undefined)
  assert.deepEqual((await client.page(id)).controls,[])
  assert.equal((await client.apply({task:{id}},'add',text,key)).delivery,'unknown')
  assert.equal(n,1)
})
test('a lost read can switch routes, subsequent reads stick and never replay a command',async()=>{
  const calls=[]
  const g=fake(async(m,d,r)=>{
    calls.push(m.target)
    if(m.target==='local')throw Error('transport')
    return {events:[]}
  })
  await g.call('mac',{operation:'observe',id})
  await g.call('mac',{operation:'observe',id})
  await assert.rejects(g.call('mac',{operation:'execute',id,key}),/transport/)
  assert.deepEqual(calls,['local','tunnel','tunnel','local'])
})
test('72 simulated hours with 3 restarts: bounded history and independent hourly counters',()=>{
  let clock=Date.UTC(2026,0,1)
  const dir=home()
  let stats=linkHealth(dir,()=>clock)
  for(let hour=0;hour<72;hour++){
    for(let i=0;i<120;i++){
      stats.record('mac','ssh','ok',42)
      if(i%6===0)stats.record('mac','delivery',i===0?'rejected':'ok',500)
      clock+=30000
    }
    if(hour%24===23){stats.flush();stats=linkHealth(dir,()=>clock)}
  }
  clock--
  const {totals}=stats.report('mac')
  assert.deepEqual(totals.ssh,{n:2880,ok:2880})
  assert.deepEqual(totals.delivery,{n:480,ok:456})
  assert.equal(JSON.parse(readFileSync(join(dir,'node-health.json'))).mac.samples.length,512)
})
