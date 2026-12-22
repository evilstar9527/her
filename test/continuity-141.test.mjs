import '../scripts/test-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {taskDialog} from '../src/tasks/dialog.mjs'
import {execFileSync} from 'node:child_process'
import {realpathSync,mkdtempSync,readFileSync,mkdirSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {readerSource} from '../src/tasks/session-stream.mjs'
import {bounded} from '../src/core/nodes/session-provider.mjs'

const id='codex:123456789012',key='phone-request-0001'
const root=()=>realpathSync(mkdtempSync(join(tmpdir(),'her138-')))
import {queueMessageId} from '../src/tasks/session-adapter/flight.mjs'
import {queueCodex} from '../src/core/nodes/codex-control.mjs'
import {allowed} from '../scripts/cloud/mac-agent.mjs'
import {decodeSession} from '../src/core/nodes/ssh-sessions.mjs'
test('explicit queue only, persisted receipt, delayed identical text needs exact client ID',async()=>{
  const file=join(root(),'d.json'),events=[]
  let calls=0
  const open=()=>taskDialog({file,lookup:async()=>({task:{id,readOnly:true},runs:[]}),
    think:async()=>({action:'queue'}),
    stream:{page:async()=>({controls:['queue'],events,total:events.length,screenLocked:true}),
      apply:async(data,action)=>{calls++;assert.equal(action,'queue');return {delivery:'queued',receipt:'queued'}}}})
  let d=open()
  const body={key,text:'hello',revision:(await d.detail(id)).revision,action:'queue'}
  const post=(action='queue')=>d.send(id,{...body,action},{compact:true})
  assert.equal((await post('direct')).code,409)
  assert.equal((await post('chat')).code,409)
  assert.equal((await d.send(id,body)).code,422)
  assert.equal((await post()).data.submission.delivery,'queued')
  d.close();d=open()
  assert.equal((await post()).data.submission.delivery,'queued')
  assert.equal(calls,1)
  events.push({uid:'other',role:'user',ts:Date.now(),text:'hello'})
  assert.equal((await d.detail(id)).turns.at(-1).delivery,'queued')
  events.push({...events[0],uid:'ours',clientId:queueMessageId(key),phase:'completed',ts:Date.now()+3600000})
  assert.equal((await d.detail(id)).turns.at(-1).echoUid,'ours')
  assert.equal((await post()).data.submission.delivery,'consumed')
  d.close()
})
test('queue RPC has no resume or fallback, mismatched acceptance remains unknown',async()=>{
  const r={key,id,operation:'execute',action:'queue',text:'test',deadline:Date.now()+8000}
  assert.ok(allowed(r))
  assert.ok(!allowed({...r,id:'claude:123456789012'}))
  const calls=[]
  const rpc=fn=>fn({req:async op=>{calls.push(op);return {queuedSubmission:{id:'1',clientUserMessageId:'wrong'}}}})
  assert.equal(decodeSession(await queueCodex(rpc,'sid',r),r).delivery,'unknown')
  assert.equal((await queueCodex(rpc,'sid',{...r,deadline:0})).delivery,'rejected')
  assert.deepEqual(calls,['thread/queue/add'])
})
test('busy locked desktop exposes queue but never converts direct send',()=>{
  const home=root(),sid='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',bin=join(home,'bin')
  const dir=join(home,'.codex/sessions/2026/12/21'),file=join(dir,sid+'.jsonl')
  mkdirSync(dir,{recursive:true});mkdirSync(bin)
  for(const tool of ['codex','cua-driver'])writeFileSync(join(bin,tool),'#!/bin/sh\nexit 1\n',{mode:0o700})
  const rows=[{type:'session_meta',payload:{id:sid,cwd:home}},
    {timestamp:'2026-12-21T08:00:00Z',type:'event_msg',payload:{type:'item_completed',item:{type:'UserMessage',id:'u',content:[{text:'question'}]}}},
    {type:'event_msg',payload:{type:'task_started',turn_id:'abc'}},{type:'unrelated',extra:'x'.repeat(140000)}]
  writeFileSync(file,rows.map(x=>JSON.stringify(x)).join('\n')+'\n')
  execFileSync('/usr/bin/sqlite3',[join(home,'.codex/state_5.sqlite'),`create table threads(id,cwd,rollout_path,source,title,name,originator,archived);
    insert into threads values('${sid}','${home}','${file}','desktop','sample','sample','Codex Desktop',0)`])
  const worker=readFileSync(new URL('../src/core/nodes/ssh-session-worker.mjs',import.meta.url),'utf8')
  function query(request,locked,held=true){
    const mocked=worker.replace("command('/usr/sbin/lsof',","mockWriter(")
      .replace('const writer=path.join', "const mockWriter=()=>"+JSON.stringify(held?'p123\nccodex\nf12':'')+";const writer=path.join")
      .replaceAll("process.platform==='darwin'","true").replaceAll("command('/usr/sbin/ioreg',['-n','Root','-d1'])",JSON.stringify(locked?'"CGSSessionScreenIsLocked"=Yes':''))
    const code=[readerSource,bounded.toString(),'const codexRpc=null,queueCodex=async()=>({delivery:"queued"}),workerSource="",remoteTask=async()=>({locked:true})',mocked,'await serveSession('+JSON.stringify({device:'mac',root:home,queueBin:bin,desktop:true,nativeIndex:true,request})+')'].join('\n')
    return JSON.parse(execFileSync(process.execPath,['--input-type=module'],{input:code,env:{HOME:home,PATH:bin},timeout:5000,encoding:'utf8'}))
  }
  const target=query({operation:'discover'},true).items[0].id
  const read=locked=>query({operation:'observe',id:target},locked)
  const writer=join(home,'.codex/thread-writer-locks',sid+'.lock')
  assert.equal(read(true).consumer,'missing')
  mkdirSync(join(home,'.codex/thread-writer-locks'))
  writeFileSync(writer,'')
  const page=read(true)
  assert.deepEqual(page.controls,['queue'])
  const r={operation:'execute',id:target,binding:page.binding,action:'queue',key,deadline:Date.now()+8000,last:page.events.at(-1).uid,busy:true,text:'test'}
  assert.equal(query({...r,action:'add'},true).delivery,'rejected')
  assert.equal(query({...r,binding:'old'},true).delivery,'rejected')
  assert.equal(query(r,true).delivery,'queued')
  rows.push({type:'event_msg',payload:{type:'task_complete',turn_id:'abc'}})
  writeFileSync(file,rows.map(x=>JSON.stringify(x)).join('\n')+'\n')
  const idle={operation:'observe',id:target}
  assert.deepEqual(query(idle,true,false).controls,[])
  assert.equal(query(idle,false,false).consumer,'missing')
  assert.deepEqual(query(idle,false,true).controls,['queue'])
  const held=query(idle,true,true)
  assert.equal(held.busy,false)
  assert.deepEqual(held.controls,['queue'])
  const send={...r,binding:held.binding,last:held.events.at(-1).uid,busy:false}
  assert.equal(query({...send,action:'add'},true,true).delivery,'rejected')
  assert.equal(query(send,true,false).reason,'no_consumer')
  assert.equal(query(send,true,true).delivery,'queued')
  assert.equal(query({...send,binding:query(idle,false,true).binding},false,true).delivery,'queued')
})
