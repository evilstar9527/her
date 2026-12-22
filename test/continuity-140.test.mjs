import {queueMessageId} from '../src/tasks/session-adapter/flight.mjs'
import '../scripts/test-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {PassThrough} from 'node:stream'
import {createHash} from 'node:crypto'
import {mkdtempSync,realpathSync,writeFileSync,mkdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {macChannel} from '../src/core/nodes/mac-channel.mjs'
import {taskDialog} from '../src/tasks/dialog.mjs'
import {readerSource} from '../src/tasks/session-stream.mjs'
import {execFileSync} from 'node:child_process'
import {serveHistory} from '../src/channels/app/history.mjs'
import {allowed} from '../scripts/cloud/mac-agent.mjs'
const root=()=>realpathSync(mkdtempSync(join(tmpdir(),'her140-')))
const id='codex:0123456789ab',keys=['receipt-fixture-01','receipt-fixture-02','receipt-fixture-03']
function pipe(t,onFrame){
  const child=new EventEmitter()
  child.stdout=new PassThrough()
  child.stdin=new PassThrough()
  child.kill=()=>child.emit('close')
  const frames=[]
  const emit=row=>child.stdout.write(JSON.stringify(row)+'\n')
  child.stdin.on('data',data=>{
    const msg=JSON.parse(data)
    frames.push(msg)
    onFrame(msg,emit,child)
  })
  const link=macChannel(()=>child,60)
  t.after(link.close)
  link.start({})
  emit({hello:139,protocol:140,profile:createHash('sha256').update(JSON.stringify(Array(6).fill(null))).digest('hex')})
  return {frames,link}
}
const command=()=>({operation:'execute',action:'add',deadline:Date.now()+4000,key:keys[0],id,text:'fixture'})
test('silent half-open connection and stale pong never receive the command',async t=>{
  const {link,frames}=pipe(t,({ping},emit)=>emit({pong:ping+1}))
  await assert.rejects(link.call(command()),/not-dispatched/)
  assert.equal(link.ready,false)
  assert.equal(link.status().failures,1)
  assert.equal(frames.length,1)
  assert.ok(frames[0].ping)
})
test('disconnect after dispatch remains uncertain and does not issue a second write',async t=>{
  const {link,frames}=pipe(t,({ping},emit,child)=>ping?emit({pong:ping}):child.kill())
  await assert.rejects(link.call(command()),/transport/)
  assert.equal(frames.filter(x=>x.r).length,1)
})
test('batch receipt lookup is bounded, ordered and read only',async t=>{
  const r={operation:'receipts',id,keys}
  assert.ok(allowed(r))
  assert.equal(allowed({...r,keys:Array(33).fill(keys[0])}),false)
  const {link}=pipe(t,({n},emit)=>emit({n,value:{states:['sent',null,'rejected']}}))
  assert.deepEqual(await link.call(r),['sent',null,'rejected'])
})
test('old accepted and rejected messages resolve while newest stays unknown, no execution replay',async()=>{
  const queries=[],events=[]
  let writes=0
  const dialog=taskDialog({stream:{page:async()=>({controls:['add'],screenLocked:true,events,total:events.length}),
      apply:async()=>{writes++;throw Error('lost')},
      receipts:async(_,keys)=>{queries.push(keys);return keys.length===3?['sent','rejected','unknown']:['unknown']}},
    lookup:async()=>({task:{id,readOnly:true},runs:[]})})
  for(const key of keys)await dialog.send(id,{key,action:'direct',text:key,revision:(await dialog.detail(id)).revision},{compact:true})
  const now=Date.now()
  await dialog.recover(now+6000)
  await dialog.recover(now+26000)
  assert.deepEqual(queries,[keys,[keys[2]]])
  assert.deepEqual(dialog.traces(id).map(x=>x.delivery),['unknown','rejected','sent'])
  assert.equal(dialog.progress().unknown,1)
  assert.equal(dialog.progress().locked,3)
  events.push({uid:'one',text:keys[0],role:'user',ts:now,phase:'running',clientId:queueMessageId(keys[0])})
  const visible=async()=>(await dialog.detail(id)).turns[0]
  assert.equal((await visible()).echoUid,'one')
  assert.equal((await visible()).phase,'running')
  events[0].phase='completed'
  assert.equal((await visible()).phase,'completed')
  assert.equal(dialog.progress().completed,1)
  assert.equal(writes,3)
})
test('stage evidence is scoped to the matching user turn and never exports raw turn ids',()=>{
  const sid='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const home=root()
  const dir=join(home,'.codex/sessions/2026/12/21')
  mkdirSync(dir,{recursive:true})
  const file=join(dir,sid+'.jsonl')
  const data=[{type:'session_meta',payload:{id:sid,cwd:home}}]
  for(const [turn,stop] of [['private1','task_complete'],['private2','turn_aborted'],['private3',null]]){
    for(const type of ['task_started','item_completed',stop].filter(Boolean))
      data.push({type:'event_msg',payload:{type,turn_id:turn,item:{type:'UserMessage',id:'u'+data.length,content:[{text:'fixture'}]}}})
  }
  writeFileSync(file,data.map(x=>JSON.stringify(x)).join('\n')+'\n')
  const opts={kind:'codex',file,sid,stages:true}
  const {events}=JSON.parse(execFileSync(process.execPath,['--input-type=module'],{
    env:{HOME:home},input:readerSource+'\nconsole.log(JSON.stringify(readSession('+JSON.stringify(opts)+')))'
  }))
  assert.deepEqual(events.filter(x=>x.role==='user').map(x=>x.phase),['completed','interrupted','running'])
  assert.ok(!events.some(x=>x.phaseId))
})
test('paired pinned snapshots never carry bindings, commands or stale content',async()=>{
  const dir=root(),headers={'x-companion-client':'android','x-companion-history':'a'.repeat(64),'x-her-protocol':'2','x-her-offline':'pinned'}
  let stale=false
  const memory={nodes:{page:async(i,b,flag)=>{
    assert.equal(flag,'pinned')
    return {stale,events:[{uid:'1',text:'test',role:'user'}],binding:'never',controls:['add']}
  }}}
  let body,code
  const run=()=>serveHistory({url:'/tasks?id='+id,headers,method:'GET'},
    {writeHead(n){code=n;return this},end(s){body=JSON.parse(s)}},memory,dir)
  await run()
  assert.equal(code,200)
  assert.equal(body.stream.binding,undefined)
  assert.equal(body.stream.controls,undefined)
  stale=true;await run()
  assert.equal(code,503)
})
