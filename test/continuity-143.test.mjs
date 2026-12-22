import '../scripts/test-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdirSync,mkdtempSync,writeFileSync,appendFileSync,readFileSync,realpathSync,renameSync} from 'node:fs'
import {join} from 'node:path'

import {execFileSync} from 'node:child_process'
import {DatabaseSync} from 'node:sqlite'
import {desktopControl,terminalControl} from '../src/core/nodes/client-control.mjs'
import {Flight,queueMessageId} from '../src/tasks/session-adapter/flight.mjs'
import {taskDialog} from '../src/tasks/dialog.mjs'
import {readerSource} from '../src/tasks/session-stream.mjs'
import {remoteTask,taskWorker} from '../src/core/nodes/task-worker.mjs'
import {ledger,allowed} from '../scripts/cloud/mac-agent.mjs'
import {noteQuality} from '../src/memory/service.mjs'

const temp=()=>realpathSync(mkdtempSync(join('/tmp','her143-')))
const id='codex:123456789012',key='phone143-attempt-1'
test('busy control never touches desktop, terminal or tmux on add',async()=>{
  for(const control of [desktopControl,terminalControl]){
    const fail=()=>assert.fail('unexpected desktop action')
    const result=await control({request:{action:'add',busy:true,text:'补充'},call:fail,identity:fail,run:fail})
    assert.equal(result.delivery,'rejected')
  }
})
test('same text and timestamps are not evidence; only exact identities can claim echoes',()=>{
  const f=new Flight({},()=>{})
  for(const k of [key,key+'b'])f.add(k,'继续',1,'original')
  const match=(uid,clientId,history='original')=>f.match('继续',uid,Date.now(),2,history,clientId)
  assert.equal(match('foreign'),null)
  assert.equal(match('foreign',queueMessageId(key),'other'),null)
  assert.equal(match('second',queueMessageId(key+'b')),key+'b')
  assert.equal(match('first',queueMessageId(key)),key)
  assert.equal(match('third',queueMessageId(key)),null)
})
test('queue check and cancellation scope by stored attempt, never send again',async()=>{
  const f=join(temp(),'tasks.json')
  let sends=0
  const make=()=>taskDialog({file:f,lookup:async()=>({task:{id,readOnly:true},runs:[]}),
    stream:{page:async()=>({controls:['queue'],events:[]}),apply:async()=>{sends++;return {delivery:'queued'}},
    queueCheck:async(target,k,cancel)=>{assert.deepEqual([target,k],[id,key]);return {state:cancel?'cancelled':'waiting'}}}})
  const d=make(),send=body=>d.send(id,body,{compact:true})
  const first={action:'queue',key,revision:(await d.detail(id)).revision,text:'继续'}
  await send(first)
  const trace=d.traces(id)[0].id
  assert.equal((await send({action:'cancelQueue',trace:'wrong'})).code,409)
  assert.equal((await send({action:'checkQueue',trace})).data.delivery,'queued')
  assert.equal((await send({action:'cancelQueue',trace})).data.delivery,'cancelled')
  d.close()
  const restart=make()
  assert.equal((await restart.send(id,first,{compact:true})).data.submission.delivery,'cancelled')
  assert.equal(sends,1)
  restart.close()
})
test('ledger remembers native queue identity, scope and cancellation without a prompt',()=>{
  const db=new DatabaseSync(':memory:'),r={operation:'queueCheck',key,id,cancel:true,deadline:Date.now()+8000}
  assert.equal(allowed(r),true)
  assert.equal(allowed({...r,id:'claude:123456789012'}),false)
  const l=ledger(db)
  l.reserve(r);l.finish(r,'queued','q1')
  assert.equal(ledger(db).queueId(r),'q1')
  assert.equal(l.queueId({...r,key:key+'b'}),undefined)
  l.finish(r,'cancelled')
  assert.equal(l.status(r),'cancelled')
  db.close()
})
test('offset index supports older pages, partial lines, append, phase changes and replacement',()=>{
  const home=temp(),sid=crypto.randomUUID(),dir=join(home,'.codex/sessions')
  mkdirSync(dir,{recursive:true})
  const file=join(dir,sid+'.jsonl')
  const event=payload=>JSON.stringify({timestamp:'2026-12-01T00:00:00Z',ordinal:1,type:'event_msg',payload})+'\n'
  const header=JSON.stringify({type:'session_meta',payload:{id:sid}})+'\n'
  const message=i=>event({type:'item_completed',item:{id:''+i,type:'UserMessage',client_id:queueMessageId(''+i),content:[{text:'body'+i}]}})
  writeFileSync(file,header+event({type:'task_started',turn_id:'a'})+Array.from({length:90},(_,i)=>message(i)).join('')+message(90).slice(0,-1))
  const read=window=>JSON.parse(execFileSync(process.execPath,['--input-type=module'],{env:{HOME:home,TMPDIR:home},
    input:readerSource+'\nconsole.log(JSON.stringify(readSession('+JSON.stringify({file,sid,kind:'codex',stages:true,window})+')))',encoding:'utf8'}))
  const page=read({})
  assert.equal(page.total,90);assert.equal(page.before,55)
  assert.equal(page.events[0].text,'body55')
  assert.equal(page.events[0].phase,'running')
  appendFileSync(file,'\n'+event({type:'task_complete',turn_id:'a'}))
  const older=read({before:55,clientId:queueMessageId('1')})
  assert.equal(older.total,91)
  assert.equal(older.echo.text,'body1')
  assert.equal(older.events[0].phase,'completed')
  assert.equal(older.events[0].text,'body20')
  writeFileSync(file+'.new',header+message(200))
  renameSync(file+'.new',file)
  assert.equal(read({}).events[0].text,'body200')
})
test('terminal evidence survives a vanished worker without replaying the original prompt',()=>{
  const home=temp(),dir=join(home,'.her-ssh'),id=crypto.randomUUID()
  mkdirSync(dir,{mode:0o700})
  const env={HOME:home,PATH:home+':'+process.env.PATH}
  const target={id,engine:'claude',device:'mac',area:'personal'}
  writeFileSync(join(home,'claude'),'#!/bin/sh\ncat >/dev/null\necho \'{"type":"result","result":"done","is_error":false}\'\n',{mode:0o700})
  const program="import {spawn} from 'node:child_process';await ("+taskWorker.toString()+")()"
  const run=JSON.stringify({...target,dir,cwd:home,socket:join(dir,'r-'+id),args:[],prompt:'PRIVATE_REQUEST',timeout:5000})
  // Exit the test process once the real worker has committed its checkpoint.
  execFileSync(process.execPath,['--input-type=module','-e',program+';process.exit()'],{input:run,env,timeout:6000})
  const raw=readFileSync(join(dir,'final-'+id),'utf8')
  assert.ok(!raw.includes('PRIVATE_REQUEST'))
  const replay=args=>execFileSync(process.execPath,['--input-type=module'],{env,encoding:'utf8',
    input:'console.log(JSON.stringify(await ('+remoteTask.toString()+')('+JSON.stringify({...target,op:'attach',offset:92,...args})+')))'})
  assert.match(replay({}),/done/)
  assert.match(replay({area:'wrong'}),/missing/)
})
test('memory audit counts corrected text reoccurrence without modifying notes',()=>{
  const notes=[{pinned:true,quote:'original'},{outdated:true,quote:'discard'}]
  const before=JSON.stringify(notes)
  assert.equal(noteQuality(notes,{x:[{text:'original'}]}).reappeared,1)
  assert.equal(JSON.stringify(notes),before)
})

test('native queue recovery confirms by identity only, avoids busy polling and stale acceptance',async()=>{
  let sends=0,checks=0,consumer='present',busy=true,result={state:'absent'}
  const events=[]
  const d=taskDialog({file:join(temp(),'queue.json'),lookup:async()=>({task:{id,readOnly:true},runs:[]}),
    stream:{page:async()=>({controls:consumer==='present'?['queue']:[],consumer,busy,events}),
      apply:async()=>{sends++;return {delivery:'queued'}},receipts:async()=>['queued'],
      queueCheck:async(target,k,cancel)=>{checks++;assert.deepEqual([target,k,cancel],[id,key,false]);return result}}})
  const request={action:'queue',key,revision:(await d.detail(id)).revision,text:'继续'}
  assert.equal((await d.send(id,request,{compact:true})).data.submission.delivery,'queued')
  const last=async()=>(await d.detail(id)).turns.at(-1)
  const base=Date.now()
  assert.equal((await last()).queueStatus,'busy')
  await d.recover(base+31000)
  assert.equal(checks,0)
  busy=false
  consumer='missing'
  assert.equal((await last()).queueStatus,'missing')
  await d.recover(base+45000)
  assert.equal((await last()).delivery,'unknown')
  assert.equal((await last()).queueStatus,'unconfirmed')
  await d.recover(base+68000)
  assert.equal(checks,1)
  assert.equal((await last()).delivery,'unknown')
  consumer='present'
  result={state:'echo',uid:'verified',phase:'running'}
  await d.recover(base+125000)
  assert.equal((await last()).delivery,'consumed')
  events.push({role:'user',uid:'verified',ts:Date.now(),clientId:queueMessageId(key),phase:'completed'})
  assert.equal((await last()).phase,'completed')
  assert.equal(sends,1)
  d.close()
})
