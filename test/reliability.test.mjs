import '../scripts/test-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {STATE_DIR} from '../src/infrastructure/config.mjs'
import {conversation} from '../src/core/conversation.mjs'
import {lifeCap} from '../src/core/runtime.mjs'
import {isolatedWorkers} from '../src/tasks/supervisor.mjs'
import {partitionState,writeDocument,flattenState} from '../src/infrastructure/storage/records.mjs'
import {serveHistory} from '../src/channels/app/history.mjs'
import {heartbeatDelay,changedLink} from '../scripts/cloud/mac-link.mjs'

const tmp=()=>mkdtempSync(join(STATE_DIR,'isolated-'))
test('a hung reflection never delays planning or workspace lookup; cancellation drains all workers',async()=>{
  const entry=join(tmp(),'entry.mjs')
  writeFileSync(entry,"process.on('message',m=>{if(m.method!=='reflect')process.send({value:m.method})})")
  const pool=isolatedWorkers({entry,timeout:5000,limit:1})
  const wait=assert.rejects(pool.reflect('blocked'),/closed/)
  try{
    assert.equal(await pool.decide({},[]),'decide')
    assert.equal(await pool.classify([]),'classify')
  }finally{pool.close();await wait}
})
test('failures back off across restart and do not hold the reading queue',async()=>{
  const file=join(tmp(),'status.json'),read=()=>JSON.parse(readFileSync(file))
  let count=0,reading=0
  const get=()=>lifeCap({reflect(){},explore(){}},()=>({runLife(input){
    if(input.operation==='explore'){reading++;return}
    if(++count<3)throw Object.assign(Error('no raw error in file'),{status:429})
  }}),file)
  for(const time of [1,120001,240001,360001]){
    const c=get()
    c.onHeartbeat(time);await Promise.all(c.inflight())
    if(time===240001){
      assert.equal(read().reflect.reason,'HTTP 429')
      assert.equal(read().reflect.next,360001)
      assert.equal(count,2)
      assert.equal(reading,3)
    }
  }
  assert.equal(read().reflect.failures,0)
  assert.equal(count,3)
})
test('memory backlog survives window rollover and invalid inference, corrections stay out of recall',async()=>{
  const dir=tmp(),now=Date.now(),quote='我喜欢去看陶艺展'
  const turns=Array.from({length:1010},(_,i)=>({id:'turn'+i,at:now-1100+i,user:i===1?quote:'好的',reply:'好'}))
  writeFileSync(join(dir,'conversation.jsonl'),turns.map(x=>JSON.stringify(x)).join('\n')+'\n')
  writeFileSync(join(dir,'memory.json'),JSON.stringify({next:1,notes:[],cursor:'turn0'}))
  const bad=conversation({dir,parse:async()=>({})})
  await assert.rejects(bad.reflect(now),/invalid reflection/)
  const c=conversation({dir,parse:async text=>{
    const input=JSON.parse(text)
    if(input.messages)assert.equal(input.messages[0].text,quote)
    return {notes:[{n:1,quote}],entries:[]}
  }})
  await c.reflect(now)
  assert.equal(JSON.parse(readFileSync(join(dir,'memory.json'))).cursor,'turn16')
  const note=()=>c.lifeView().rows.find(x=>x.token)
  const first=note()
  assert.equal(c.editNote({...first,action:'correct',text:'我喜欢参加读书会'}),200)
  assert.equal(c.editNote({...first,action:'forget'}),409)
  assert.equal(note().history[0].text,quote)
  assert.equal(c.editNote({...note(),action:'correct',text:quote}),200)
  assert.equal(note().text,quote)
  assert.equal(c.editNote({...note(),action:'forget'}),200)
  assert.deepEqual(JSON.parse(readFileSync(join(dir,'memory.json'))).corrections,{})
})
test('only changed rows are written, rollback reconstitutes state and version',()=>{
  const db=new DatabaseSync(':memory:')
  db.exec('create table state(name text primary key,data text,revision integer)')
  const key='private/memory.json',o={next:3,notes:[{id:1,quote:'a,b'},{id:2,quote:'测试'}],empty:[]}
  db.prepare('insert into state values(?,?,?)').run(key,JSON.stringify(o),7)
  partitionState(db)
  const before=db.prepare('select total_changes() n').get().n
  o.notes[0].quote='changed'
  writeDocument(db,key,JSON.stringify(o),o)
  assert.equal(db.prepare('select total_changes() n').get().n-before,2)
  flattenState(db)
  const row=db.prepare('select * from state').get()
  assert.equal(row.revision,8);assert.deepEqual(JSON.parse(row.data),o)
  db.close()
})
test('receipt lookup is scoped to the paired task and never replays a command',async()=>{
  const dir=tmp(),key='a'.repeat(32)
  let result
  const memory={taskDetail:id=>({task:{id}}),taskDialog:{context:id=>id==='a'?{turns:[{key,delivery:'rejected',answer:'locked'}]}:null},
    taskSend(){assert.fail('never send')}}
  for(const id of ['a','b']){
    await serveHistory({method:'GET',url:'/tasks?id='+id,headers:{'x-companion-history':'b'.repeat(64),'x-companion-client':'android','x-her-check':key}},
      {writeHead(code){assert.equal(code,200);return this},end(value){result=JSON.parse(value)}},memory,dir)
    assert.equal(result.checked?.delivery,id==='a'?'rejected':undefined)
  }
})
test('battery backoff preserves immediate network change detection',()=>{
  assert.equal(heartbeatDelay(1,true),2000)
  assert.equal(heartbeatDelay(61000,false),30000)
  const delay=heartbeatDelay(61000,true)
  const state={network:'a',last:0,ack:0,delay}
  assert.equal(delay,90000)
  assert.equal(changedLink(state,90000,'a'),false)
  assert.equal(changedLink(state,1200,'b'),true)
})
