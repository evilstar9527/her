import '../scripts/test-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {directory} from '../src/core/nodes/directory.mjs'
import {taskHub} from '../src/tasks/hub.mjs'
import {sessions} from '../src/tasks/sessions.mjs'

const id='codex:aaaaaaaaaaaa'
const item={id,title:'name',host:'Mac',agent:'Codex',repository:'demo',workSpace:[],project:['demo'],status:'done'}
test('identity stays stable across direct and federated discovery',async()=>{
  const list=(address,namespace)=>sessions({},{herdr:async()=>[{address,agent:'claude'}],namespace,local:async()=>[]})
  const a=await list('edge/t1'),b=await list('t1','edge/')
  assert.equal(a.items[0].id,b.items[0].id)
})
test('offline snapshots cannot authorize writes or survive a memory reset',async()=>{
  let live=true,epoch=1,count=0
  const d=directory({status:()=>[{role:'mac',sessions:true}],
    call:async()=>{if(!live)throw Error('offline');count++;return {items:[item],unavailable:[]}}},{epoch:()=>epoch,now:()=>live?0:60000})
  assert.equal((await d.discover({query:'demo'})).items[0].title,'demo')
  live=false
  const cached=await d.discover()
  assert.equal(cached.items[0].stale,true)
  assert.equal(cached.items[0].status,'unknown')
  assert.equal((await d.page(id)).unavailable,true)
  await d.apply({task:{id},stream:{binding:'old',controls:['add']}},'add','x')
  assert.equal(count,1)
  epoch++
  assert.equal((await d.discover()).items.length,0)
})
test('only a private targeted lookup can pin an external session, stale changes are blocked',async()=>{
  const page={binding:'x',turn:1,controls:['resume'],events:[{uid:'a',text:'latest',role:'user'},...Array.from({length:6},(_,i)=>({uid:String(i),text:'progress',role:'assistant'}))]}
  const memory={nodes:{status:()=>[],page:async()=>page},taskDialog:{detail:async()=>({stream:page,actions:['resume']})}}
  const hub=taskHub({core:{},memory,external:async()=>({items:[{...item,readOnly:true}]})})
  const r={tool:'observe',scope:'sessions',goal:'查看',context:'',target:id}
  assert.equal((await hub.execute(r,{textChannel:true})).session,undefined)
  const result=await hub.execute(r)
  assert.equal(result.session.recent[0].text,'latest')
  const observed=hub.capture().observed
  assert.ok(observed[0].sessionControl)
  page.turn++
  const work={tool:'work',operation:'resume',target:id,goal:'继续',context:''}
  assert.equal((await hub.execute(work,{observed,key:'example',utterance:'继续'})).status,'blocked')
})
test('voice follow-up reuses the inspected binding and routes only to its original node',async()=>{
  const page={binding:'x',turn:1,controls:['resume'],events:[{uid:'a',text:'latest',role:'user'}]}
  const sent=[]
  const memory={nodes:{status:()=>[],page:async()=>page},taskDialog:{
    detail:async()=>({stream:page,actions:['resume'],revision:'same'}),
    send:async(id,body)=>{sent.push({id,...body});return {data:{turns:[{answer:'received'}]}}}
  }}
  const hub=taskHub({core:{},memory,external:async()=>({items:[{...item,readOnly:true}]})})
  await hub.execute({tool:'observe',scope:'sessions',goal:'查看',context:'',target:id})
  const observed=hub.capture().observed
  const work={tool:'work',operation:'resume',target:id,goal:'继续核对',context:''}
  const run=hub.turn({observed,key:'example',utterance:'继续核对'})
  assert.equal((await run(work)).literal,'received')
  assert.equal(sent.length,1)
  assert.equal(sent[0].action,'resume')
  assert.equal(sent[0].id,id)
})

test('SSH-only discovery, read and continuation use the registered device, offline cache grants no writes',async()=>{
  let ready=true
  const calls=[]
  const sid='claude:111111111111'
  const pool={status:()=>[{role:'box',sessions:true}],call:async(role,r)=>{
    if(!ready)throw Error('offline')
    calls.push(r.operation)
    assert.equal(role,'box')
    if(r.operation==='discover')return {items:[{...item,id:sid,agent:'Claude'}],providers:['claude'],unavailable:[]}
    if(r.operation==='observe')return {binding:'a',events:[{uid:'latest'}],controls:['resume']}
    assert.equal(r.binding,'a')
    assert.equal(r.last,'latest')
    return 'sent'
  }}
  const d=directory(pool,{now:()=>ready?0:60000})
  assert.equal((await d.discover()).items[0].host,'box')
  const data={task:{id:sid},stream:await d.page(sid)}
  assert.equal(await d.apply(data,'resume','next'),'sent')
  ready=false
  assert.ok((await d.discover()).items[0].stale)
  assert.match(await d.apply(data,'resume','next'),/离线/)
  assert.deepEqual(calls,['discover','observe','execute'])
})
test('work transcripts are resolved on the saved host for either engine',async()=>{
  for(const kind of ['codex','claude']){
    const d=directory({status:()=>[],call:async(role,r)=>({role,kind:r.source.kind})},{work:()=>({device:'station',kind,sid:'id'})})
    assert.deepEqual(await d.page('work:42'),{role:'station',kind})
  }
})
test('ambiguous session ids cannot control a different device',async()=>{
  const d=directory({status:()=>['a','b'].map(role=>({role,sessions:true})),call:async(role,r)=>{
    assert.equal(r.operation,'discover')
    return {items:[item],unavailable:[]}
  }})
  assert.equal((await d.page(id)).unavailable,true)
})
test('voice and paired history use the same SSH directory, including multi-field queries',async()=>{
  const nodes=directory({status:()=>[{role:'mac',sessions:true}],
    call:async()=>({items:[item],unavailable:[]})})
  const hub=taskHub({core:{},memory:{nodes,taskObserve:()=>[]}})
  const inspect=query=>hub.execute({tool:'observe',scope:'sessions',goal:'查看',context:'',query},{})
  const result=await inspect('Mac Codex name')
  assert.deepEqual(result.unavailable,[])
  assert.equal(result.items[0].id,id)
  assert.equal(result.items[0].title,'demo')
  assert.equal((await inspect('Mac Claude')).items.length,0)
  assert.equal((await nodes.discover({paired:true,query:'Mac name'})).items[0].title,'name')
})
test('board never waits for a slow index, coalesces refresh and recovers without new user input',async()=>{
  let t=10,n=0
  const scan=Promise.withResolvers()
  const d=directory({status:()=>[{role:'mac',sessions:true,reachable:true,checkedAt:t}],
    call:async()=>++n===2?scan.promise:{items:[{...item,title:String(n)}],unavailable:[]}},{now:()=>t})
  await d.discover()
  t+=60000
  const browse=()=>d.discover({paired:true,browse:true})
  const [a,b]=await Promise.all([browse(),browse()])
  assert.equal(a.items[0].title,'1')
  assert.equal(b.items[0].stale,true)
  assert.equal(n,2)
  scan.reject(Error('slow'))
  await d.discover()
  assert.equal(d.status()[0].online,true)
  assert.equal(d.status()[0].sync,'retrying')
  await d.recover()
  assert.equal(n,2)
  t+=2000
  await Promise.all([d.recover(),d.recover()])
  assert.equal(n,3)
  assert.equal((await browse()).items[0].title,'3')
  assert.equal(d.status()[0].sync,'ready')
})
test('cancel during session inspection does not send',async()=>{
  const page={binding:'x',turn:1,controls:['resume'],events:[{uid:'a',text:'latest',role:'user'}]}
  const abort=new AbortController(),sent=[]
  const memory={nodes:{status:()=>[],page:async()=>page},taskDialog:{
    detail:async()=>({cancel:abort.abort(),stream:page,actions:['resume'],revision:'same'}),
    send:async(id,body)=>{sent.push({id,...body});return {data:{turns:[{answer:'received'}]}}}
  }}
  const hub=taskHub({core:{},memory,external:async()=>({items:[{...item,readOnly:true}]})})
  await hub.execute({tool:'observe',scope:'sessions',goal:'查看',context:'',target:id})
  const observed=hub.capture().observed
  const work={tool:'work',operation:'resume',target:id,goal:'继续核对',context:''}
  const run=hub.turn({observed,signal:abort.signal,key:'cancelled',utterance:'继续核对'})
  await Promise.resolve(run(work)).catch(()=>{})
  assert.equal(abort.signal.aborted,true)
  assert.equal(sent.length,0)
})

test('queue routing is unique to an enrolled device and fails closed on duplicate IDs',async()=>{
  const roles=['mac','macbook-pro']
  let duplicate=false
  const d=directory({status:()=>roles.map(role=>({role,sessions:true})),
    call:async role=>({items:role===roles[1]||duplicate?[item]:[]})})
  assert.equal(d.registeredOwner(id),undefined)
  await d.discover()
  assert.equal(d.registeredOwner(id),roles[1])
  duplicate=true
  await d.refresh('mac')
  assert.equal(d.registeredOwner(id),undefined)
})
