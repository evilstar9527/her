import '../scripts/test-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {setTimeout as wait} from 'node:timers/promises'
import {spawn,execFileSync} from 'node:child_process'
import {mkdtempSync,writeFileSync,realpathSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {allowed,ledger} from '../scripts/cloud/mac-agent.mjs'
import {macChannel} from '../src/core/nodes/mac-channel.mjs'
import {taskDialog} from '../src/tasks/dialog.mjs'
import {serveHistory} from '../src/channels/app/history.mjs'
import {withPhoneBudget,readOptions} from '../src/infrastructure/phone-budget.mjs'

const root=()=>realpathSync(mkdtempSync(join(tmpdir(),'her139-')))
const id='codex:0123456789ab',key='00000000-0000-0000-0000-000000000001'
const request=()=>({operation:'execute',id,key,text:'fixture',action:'add',deadline:Date.now()+7000})
test('Mac ledger survives restart with opaque keys and never reissues an uncertain write',()=>{
  const file=join(root(),'db'),db=new DatabaseSync(file)
  const r=request()
  assert.equal(allowed(r),true)
  for(const bad of [{source:{}},{key:''},{id:'work:0'},{action:'exec'},{deadline:Infinity},{text:''}])
    assert.equal(!!allowed({...r,...bad}),false)
  assert.equal(ledger(db).reserve(r),null)
  db.close()
  const l=ledger(new DatabaseSync(file))
  assert.equal(l.reserve(r),'unknown')
  l.finish(r,'sent')
  assert.equal(l.reserve(r),'sent')
  for(const s of [r.text,id,key])assert.equal(readFileSync(file).includes(s),false)
})
test('private socket multiplexes, validates profile, recovers lost device receipts and cancels watch',async t=>{
  const dir=root(),profile={desktop:true,roots:{personal:dir}}
  execFileSync(process.execPath,['scripts/cloud/build-agent.mjs',dir],{input:JSON.stringify(profile)})
  execFileSync(process.execPath,['--check',join(dir,'worker.mjs')])
  // No GUI or real account. Simulate a disconnected caller after acceptance.
  writeFileSync(join(dir,'worker.mjs'),`let raw='';for await(const c of process.stdin)raw+=c
const r=JSON.parse(raw)
if(r.operation==='watch'){console.log('{"changed":true}');setInterval(()=>{},10000)}
else console.log(JSON.stringify(r.operation==='execute'?{accepted:true}:r.operation==='observe'?{events:[]}:{items:[]}))`)
  const run=(...args)=>spawn(process.execPath,[join(dir,'agent.mjs'),...args])
  const proc=run()
  const link=macChannel(()=>run('bridge'))
  t.after(()=>{link.close();proc.kill()})
  for(let i=0;i<100;i++){try{readFileSync(join(dir,'current'));break}catch{await wait(20)}}
  link.start(profile)
  for(let i=0;i<100&&!link.ready;i++)await wait(20)
  assert.ok(link.ready)
  const [d,p]=await Promise.all([link.call({operation:'discover'}),link.call({operation:'observe',id})])
  assert.deepEqual(d.items,[]);assert.deepEqual(p.events,[])
  const r=request()
  assert.match(await link.call(r),/已接收/)
  await assert.rejects(link.call(r),/uncertain/)
  assert.equal(await link.call({operation:'receipt',id,key}),'sent')
  const controller=new AbortController()
  await link.call({operation:'watch',id,signal:controller.signal,notify:()=>controller.abort()})
  assert.ok(controller.signal.aborted)
  const bad=macChannel(()=>run('bridge'))
  t.after(bad.close)
  bad.start({...profile,namespace:'other'})
  await wait(220)
  assert.equal(bad.ready,false)
  proc.kill()
  await wait(150)
  assert.equal(link.ready,false)
})
test('agent acknowledgement reconciles an interrupted writer without a second apply',async()=>{
  for(const state of ['sent','rejected']){
    let writes=0
    const stream={page:async()=>({controls:['add'],events:[],total:0}),apply:async()=>{writes++;throw Error('lost')},
      receipt:async(i,k)=>{assert.equal(i,id);assert.equal(k,key);return state}}
    const dialog=taskDialog({stream,lookup:async()=>({task:{id,readOnly:true},runs:[]})})
    const body={action:'direct',key,text:'body',revision:(await dialog.detail(id)).revision}
    const send=()=>dialog.send(id,body,{compact:true})
    assert.equal((await send()).data.submission.delivery,'unknown')
    await dialog.recover(Date.now()+10000)
    assert.equal((await send()).data.submission.delivery,state)
    assert.equal(writes,1)
    assert.equal(dialog.traces(id)[0].attempt.length,24)
  }
})
test('paired phone resolves multiple outstanding submissions even with an offline target',async()=>{
  const dir=root(),headers={'x-companion-client':'android','x-companion-history':'a'.repeat(64),'x-her-protocol':'2','x-her-pending':[key,key+'2',key+'3'].join(',')}
  const memory={taskDetail:async()=>({unavailable:true}),taskDialog:{context:()=>({turns:[{key,delivery:'sent'},{key:key+'2',delivery:'rejected'},{key:key+'3',delivery:'unknown'}]})}}
  const req={url:'/tasks?id='+id,headers,method:'GET'}
  const result={},res={setHeader(k,v){result[k]=v},writeHead(code){result.code=code;return this},end(){}}
  await serveHistory(req,res,memory,dir)
  assert.equal(result.code,503)
  assert.equal(result['X-Her-Resolved'],key+'=sent,'+key+'2=rejected')
  req.method='POST'
  await serveHistory(req,res,memory,dir)
  assert.equal(result['X-Her-Delivery'],'not-submitted')
})
test('a later lookup borrows only the unused part of the phone budget',async()=>{
  await withPhoneBudget(null,async()=>{
    const initial=readOptions(90000).ms
    await wait(25)
    assert.ok(readOptions(90000).ms<initial)
  })
  assert.equal(readOptions(90000).ms,90000)
})

import {directory} from '../src/core/nodes/directory.mjs'
test('overnight offline browse retains a read-only thread, recovery refreshes the binding, reset discards it',async()=>{
  let online=true,now=5000,epoch=1,writes=0
  const d=directory({status:()=>[{role:'mac',sessions:true}],call:async(_,r)=>{
    if(r.operation==='execute')writes++
    if(!online)throw Error('offline')
    if(r.operation==='discover')return {items:[{id,title:'test',project:[],workSpace:[]}]}
    return {events:[{uid:'a',text:'private',role:'user'}],controls:['add'],binding:String(now)}
  }},{epoch:()=>epoch,now:()=>now})
  const live=await d.page(id)
  online=false;now+=12*3600000
  const offline=await d.page(id)
  assert.equal(offline.stale,true)
  assert.equal(offline.events.length,1)
  assert.equal(offline.binding,undefined)
  await d.apply({task:{id},stream:offline},'add','x',key)
  assert.equal(writes,0)
  online=true;now+=60000
  assert.notEqual((await d.page(id)).binding,live.binding)
  epoch++;online=false
  assert.equal((await d.page(id)).events.length,0)
})

test('idle lock/unlock bursts cause one immediate sync without polling the desktop',async t=>{
  const dir=root()
  const {mkdirSync}=await import('node:fs')
  mkdirSync(join(dir,'.her/mac-link'),{recursive:true})
  const script=readFileSync('scripts/cloud/mac-link.mjs','utf8').replace("'/usr/bin/ssh'",JSON.stringify(join(dir,'relay')))
  writeFileSync(join(dir,'test.mjs'),script)
  writeFileSync(join(dir,'relay'),'#!/bin/sh\nwhile read line; do echo "$line" >> "$HOME/events"; echo ok; done\n',{mode:0o700})
  writeFileSync(join(dir,'.her/mac-link/mac-screen'),'#!/bin/sh\nsleep 0.3; echo; echo; read line\n',{mode:0o700})
  const sub=spawn(process.execPath,[join(dir,'test.mjs')],{env:{HOME:dir,PATH:'/usr/bin:/bin'}})
  t.after(()=>sub.kill())
  await wait(2870)
  const lines=readFileSync(join(dir,'events'),'utf8').trim().split('\n')
  assert.deepEqual(lines.filter(x=>x==='change'),['change','change'])
})
