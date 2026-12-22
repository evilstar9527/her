import '../scripts/test-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {mkdtempSync,writeFileSync} from 'node:fs'
import {STATE_DIR} from '../src/infrastructure/config.mjs'
import {hostRecovery,decide} from '../apps/android/health.mjs'
import {sessionReader} from '../src/devices/service.mjs'
import {gatewaySSH} from '../src/core/nodes/gateway-ssh.mjs'
import {directory} from '../src/core/nodes/directory.mjs'
import {horizon} from '../src/tasks/horizon.mjs'
import {conversation} from '../src/core/conversation.mjs'
import {storageHealth} from '../src/infrastructure/storage/state.mjs'

const temp=()=>mkdtempSync(join(STATE_DIR,'beta-'))
test('same guard and repeated failed binding required for display rebuild',()=>{
  const host='123:1234567812345678',c={},t=1000000
  assert.equal(hostRecovery(c,host,'detached',t),'bind')
  assert.equal(hostRecovery(c,host,'detached',t+30000),'wait')
  assert.equal(hostRecovery(c,host,'detached',t+60000),'bind')
  assert.equal(hostRecovery(c,host,'detached',t+120000),'rebuild')
  assert.equal(hostRecovery(c,'124:1234567812345678','missing',t+120010),'bind')
  for(const state of ['sleeping','ready',undefined,'unconfigured'])assert.equal(hostRecovery(c,host,state,t+200000),'wait')
  assert.equal(decide(27,0,c,t),'busy')
  assert.equal(decide(16,0,c,t),'needs-attention')
})
test('read-only scan retries on another route without forwarding delta or commands',async()=>{
  const dir=temp(),seen=[]
  writeFileSync(join(dir,'direct.json'),JSON.stringify({mac:{area:'personal',target:'local',pulse:true,sessions:true,cwd:'/work',alternates:['tunnel']}}))
  const g=gatewaySSH(dir,async()=>{},()=>{},async(m,d,r)=>{
    seen.push([m.target,r.operation,r.known])
    if(m.target==='local')throw Error('transport')
    return {items:[],unchanged:[],unavailable:[]}
  })
  await g.call('mac',{operation:'discover',known:{a:'tag'}})
  await assert.rejects(g.call('mac',{operation:'execute'}),/transport/)
  assert.deepEqual(seen,[['local','discover',{a:'tag'}],['tunnel','discover',undefined],['local','execute',undefined]])
})
test('coalescing survives 10000 reads, separates hosts and invalidates at writes',async()=>{
  let n=0
  const read=sessionReader(async()=>++n)
  const r={operation:'observe',id:'codex:aaaaaaaaaaaa'}
  for(let i=0;i<5000;i++){
    const pair=await Promise.all([read('mac',r),read('mac',{...r})])
    assert.equal(pair[0],pair[1])
  }
  assert.equal(n,5000)
  const a=read('mac',r),b=read('ubuntu',r)
  await read('mac',{operation:'execute'})
  assert.notEqual(await a,await b)
  assert.notEqual(await a,await read('mac',r))
  assert.equal(n,5004)
  assert.ok(storageHealth().samples<=256)
})
test('unavailable detail falls back to read-only events, deleted sessions never do',async()=>{
  let response={events:[{role:'user',uid:'a',text:'hello'}],controls:['add']}
  const id='codex:aaaaaaaaaaaa'
  const d=directory({status:()=>[{role:'mac',sessions:true}],call:async(_,r)=>
    r.operation==='discover'?{items:[{id,project:[],workSpace:[]}]}:response})
  await d.page(id)
  response={unavailable:true,events:[]}
  const offline=await d.page(id)
  assert.deepEqual(offline.controls,[])
  assert.equal(offline.events[0].uid,'a')
  await d.refresh('mac')
  response={missing:true}
  assert.ok((await d.page(id)).missing)
  response={unavailable:true}
  assert.equal((await d.page(id)).events.length,0)
})
test('one broken receipt cannot block later tasks and acknowledgments survive restart',async()=>{
  const file=join(temp(),'plans.json')
  const rows=['a','b'].map(id=>({id,version:1,epoch:0,amendments:[],history:[],log:[],state:'paused',notify:{version:1}}))
  writeFileSync(file,JSON.stringify({rows}))
  const open=()=>horizon({file,agent:{snapshot:()=>[]},workers:{},durable:true})
  const first=open()
  let errors=0
  await first.flush(async id=>{if(id==='a')throw Error('offline');return true},{onError:()=>errors++})
  assert.equal(errors,1)
  first.close()
  const second=open(),seen=[]
  await second.flush(async id=>{seen.push(id);return true})
  second.close()
  assert.deepEqual(seen,['a'])
})
test('offline memory recall after correction, restart and withdrawal uses current evidence',async()=>{
  for(const [topic,old,updated] of [['陶艺','周四','周五'],['滑雪','周一','周二'],['读书会','周六','周日']]){
    const dir=temp(),quote='我每'+old+'去参加'+topic,fact='我每'+updated+'去参加'+topic
    const c=conversation({dir,answer:()=> '好的',parse:()=>({notes:[{n:1,quote}],entries:[]})})
    await c.chat('first',quote)
    await c.reflect(Date.now())
    const first=c.lifeView().rows.find(x=>x.token)
    assert.equal(c.editNote({...first,action:'correct',text:fact}),200)
    const reload=()=>conversation({dir,answer:()=> '好'})
    let prompt=''
    const next=conversation({dir,answer:(_,opt)=>{prompt=opt.system;return '好的'}})
    await next.chat('restart','还记得'+topic+'吗')
    assert.ok(prompt.includes(fact))
    const current=next.lifeView().rows.find(x=>x.token)
    assert.equal(current.text,fact)
    assert.equal(current.history[0].text,quote)
    assert.equal(next.editNote({...current,action:'forget'}),200)
    assert.ok(!reload().lifeView().rows.some(x=>x.token&&[quote,fact].includes(x.text)))
  }
})
