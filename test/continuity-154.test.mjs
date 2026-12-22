import '../scripts/test-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,mkdirSync,appendFileSync,chmodSync,realpathSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {zstdCompressSync} from 'node:zlib'
import {readerSource} from '../src/tasks/session-stream.mjs'
import {compatibilityStore} from '../scripts/cloud/mac-agent.mjs'
import {monitorLinks} from '../src/core/nodes/link-health.mjs'
import {observe} from '../src/tasks/progress.mjs'
import {taskDialog} from '../src/tasks/dialog.mjs'
import {queueMessageId} from '../src/tasks/session-adapter/flight.mjs'
const temp=()=>realpathSync(mkdtempSync('/tmp/companion154-'))
function read(home,options){
  return JSON.parse(execFileSync(process.execPath,['--input-type=module'],{env:{HOME:home,TMPDIR:home},
    input:readerSource+'\nconsole.log(JSON.stringify(await readSession('+JSON.stringify(options)+')))',encoding:'utf8'}))
}
test('compatibility proof survives restart only for unchanged dependencies and private files',()=>{
  const home=temp(),app=home+'/app',worker=home+'/worker'
  writeFileSync(app,'app');writeFileSync(worker,'worker')
  const store=()=>compatibilityStore(home,[app,worker])
  const key=store().stamp()
  assert.equal(store().load(key),undefined)
  store().save(key,{cli:'1.2.3',desktop:'4.5.6'})
  assert.ok(store().load(store().stamp()).cached)
  chmodSync(home+'/queue-verified.json',0o644)
  assert.equal(store().load(key),undefined)
  chmodSync(home+'/queue-verified.json',0o600)
  appendFileSync(worker,'new')
  assert.equal(store().load(store().stamp()),undefined)
})
for(const phase of ['completed','failed','interrupted','unrelated'])test('Claude exact chain '+phase+' over page rotation and incremental reads',()=>{
  const home=temp(),sid=randomUUID(),id=randomUUID(),dir=home+'/.claude/projects/test'
  mkdirSync(dir,{recursive:true})
  const file=dir+'/'+sid+'.jsonl'
  const push=(uuid,parentUuid,type,body)=>appendFileSync(file,JSON.stringify({sessionId:sid,type,uuid,parentUuid,...body})+'\n')
  push('u',null,'user',{origin:{kind:'channel'},message:{content:'<channel source="her-companion" inbox_id="'+id+'">test</channel>'}})
  push('a','u','assistant',{message:{stop_reason:'tool_use',content:[]}})
  const page=()=>read(home,{sid,kind:'claude',window:{receipts:true}})
  assert.equal(page().events[0].phase,'running')
  push('t','a','user',{message:{content:[{type:'tool_result'}]}})
  if(phase==='interrupted')push('z','t','user',{interruptedByCancel:true})
  else push('z',phase==='unrelated'?'else':'t','assistant',{isApiErrorMessage:phase==='failed',message:{stop_reason:'end_turn',content:[]}})
  for(let i=0;i<42;i++)push('x'+i,null,'user',{message:{content:'next'}})
  const data=page()
  assert.equal(data.receipts[0].phase,phase==='unrelated'?'running':phase)
  assert.equal(data.receipts[0].clientId,id)
  assert.equal(data.events.length,35)
})
test('streamed zstd archive validates thread, offsets, phase and page size',()=>{
  const home=temp(),sid=randomUUID(),dir=home+'/.codex/sessions'
  mkdirSync(dir,{recursive:true})
  const file=dir+'/'+sid+'.jsonl.zst'
  const line=payload=>JSON.stringify({type:'event_msg',payload})+'\n'
  const content=JSON.stringify({type:'session_meta',payload:{id:sid}})+'\n'+line({type:'task_started',turn_id:'t'})+
    Array.from({length:95},(_,i)=>line({type:'item_completed',item:{type:'UserMessage',id:'u'+i,content:[{text:'msg'+i}]}})).join('')+
    line({type:'task_complete',turn_id:'t'})
  writeFileSync(file,zstdCompressSync(Buffer.from(content)))
  const page=read(home,{sid,kind:'codex',file,window:{before:50,streamArchive:true}})
  assert.equal(page.total,95);assert.equal(page.before,15);assert.equal(page.events.at(-1).text,'msg49')
  assert.equal(page.events[0].phase,'completed')
})
test('agent recovery refreshes promptly once without new SSH probes',()=>{
  let t=1000,scans=0,probes=0
  const agent={ready:true,reconnects:0,last:t}
  const tick=monitorLinks({sessions:['m'],pulses:[],health:new Map(),agentStatus:()=>agent,
    prepare:async()=>probes++},{refresh:async()=>scans++},()=>null,()=>t)
  tick();agent.ready=false;t+=1000;tick()
  agent.ready=true;agent.reconnects++;tick();tick()
  assert.deepEqual([scans,probes],[1,0])
})
test('reconnect breaks receipt backoff and recovers off-page Claude phase with no second write',async()=>{
  let generation=0,sends=0
  const id='herdr:123456789012',key=randomUUID(),clientId=queueMessageId(key)
  const d=taskDialog({file:temp()+'/test.json',lookup:async()=>({task:{id,readOnly:true},runs:[]}),stream:{
    recovery:()=>generation,
    apply:async()=>{sends++;return {delivery:'unknown'}},
    page:async()=>({controls:['add'],events:[{uid:'new',role:'assistant'}],before:40,
      receipts:generation?[{uid:'channel:'+clientId,clientId,index:1,phase:'completed'}]:[]})}})
  await d.send(id,{action:'add',key,text:'fixture',revision:(await d.detail(id)).revision},{compact:true})
  const now=Date.now()+10000
  await d.recover(now);generation++;await d.recover(now+1000)
  assert.equal(d.receipts()[0].phase,'completed')
  assert.equal(sends,1);d.close()
})
test('tool evidence preserves failed and recovered status without command contents',()=>{
  const cur={}
  for(const exit_code of [-1,0])observe(cur,{type:'item.completed',item:{id:'x',type:'command_execution',command:'pytest PRIVATE',exit_code}})
  assert.deepEqual(cur.steps.outcomes['测试'],{ok:1,failed:1,last:'ok'})
  assert.ok(!JSON.stringify(cur.steps).includes('PRIVATE'))
})
