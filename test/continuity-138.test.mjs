import '../scripts/test-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {boardReader} from '../src/tasks/board.mjs'
import {taskDialog} from '../src/tasks/dialog.mjs'
import {serveHistory} from '../src/channels/app/history.mjs'
import {noteQuality} from '../src/memory/service.mjs'
import {deviceClient} from '../src/devices/client.mjs'
import {withPhoneBudget} from '../src/infrastructure/phone-budget.mjs'
import {execFileSync} from 'node:child_process'
import {realpathSync,mkdtempSync,readFileSync,mkdirSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {readerSource} from '../src/tasks/session-stream.mjs'
import {bounded} from '../src/core/nodes/session-provider.mjs'

const id='codex:123456789012',key='phone-request-0001'
const root=()=>realpathSync(mkdtempSync(join(tmpdir(),'her138-')))
test('transient Mac outage and missing thread stay distinct through the paired GET route',async()=>{
  const dir=root()
  for(const unavailable of [[],['mac']]){
    const b=boardReader({stateReader:{snapshot:()=>({phone:[],tools:[],work:[]})},memory:{},external:async()=>({items:[],unavailable})})
    const dialog=taskDialog({lookup:b.detail,stream:{page:async()=>({unavailable:true,events:[],controls:[]})}})
    let status
    await serveHistory({url:'/tasks?id='+id,method:'GET',headers:{'x-companion-client':'android','x-companion-history':'e'.repeat(64)}},
      {writeHead(s){status=s;return this},end(){}},{taskDetail:dialog.detail},dir)
    assert.equal(status,unavailable.length?503:404)
  }
})
test('receipts survive losing the Mac after submit, explicit conflicts are not uncertain writes',async()=>{
  let online=true,calls=0
  const d=taskDialog({file:join(root(),'t.json'),lookup:async()=>online?{task:{id,readOnly:true},runs:[]}:{unavailable:['mac']},
    stream:{page:async()=>({controls:['add'],events:[],total:0}),apply:async()=>{calls++;online=false;return 'accepted'}}})
  const body={key,text:'hello',revision:(await d.detail(id)).revision,action:'direct'}
  const post=(fields={},options={})=>d.send(id,{...body,...fields},{compact:true,...options})
  assert.deepEqual(await post({text:''}),{code:422,notSubmitted:true})
  assert.deepEqual(await post({revision:'old'}),{code:409,notSubmitted:true})
  assert.deepEqual(await post({},{deadline:0}),{code:408,notSubmitted:true})
  assert.deepEqual(await post({},{signal:AbortSignal.abort()}),{code:408,notSubmitted:true})
  assert.equal(calls,0)
  assert.equal((await post()).data.submission.delivery,'sent')
  assert.equal((await post()).data.submission.delivery,'sent')
  assert.deepEqual(await post({key:key+'2'}),{code:503,notSubmitted:true})
  assert.equal(calls,1)
})
test('mobile reads are bounded, cached list is private and epoch fenced, writer is not retried',async t=>{
  const ms=[]
  let epoch=1,fail=false
  const c=deviceClient({status:()=>[{role:'mac',sessions:true}]},{epoch:()=>epoch,call:async(_,op,args,opts)=>{
    if(op!=='directory')return []
    ms.push(opts.ms)
    if(fail)throw Error('offline')
    return {items:[{id,status:'working'}],unavailable:[]}
  }})
  t.after(c.close)
  const list=()=>c.discover({paired:true,browse:true})
  await list()
  fail=true
  assert.equal((await list()).items[0].stale,true)
  assert.equal((await c.discover({browse:true})).items.length,0)
  epoch++
  assert.equal((await list()).items.length,0)
  await withPhoneBudget(new AbortController().signal,async()=>{
    await c.page(id)
    assert.equal((await c.apply({task:{id}},'add','x',key)).delivery,'unknown')
  })
  assert.deepEqual(ms.slice(-2),[18000,56000])
})
test('memory quality counts never mutate corrected or pinned notes',()=>{
  const notes=[{quote:' A ',pinned:true},{quote:'A'},{quote:'A',outdated:true},{quote:''}]
  const before=JSON.stringify(notes)
  assert.deepEqual(noteQuality(notes),{distinct:1,repeated:1,empty:1})
  assert.equal(JSON.stringify(notes),before)
})
test('a locked Desktop remains readable, rejects old GUI controls and surfaces native writer refusal',()=>{
  const home=root(),sid='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',bin=join(home,'bin')
  const dir=join(home,'.codex/sessions/2026/12/21'),file=join(dir,sid+'.jsonl')
  mkdirSync(dir,{recursive:true});mkdirSync(bin)
  for(const tool of ['codex','cua-driver'])writeFileSync(join(bin,tool),'#!/bin/sh\nexit 1\n',{mode:0o700})
  const rows=[{type:'session_meta',payload:{id:sid,cwd:home}},
    {timestamp:'2026-12-21T08:00:00Z',type:'event_msg',payload:{type:'item_completed',item:{type:'UserMessage',id:'u',content:[{text:'question'}]}}},
    {type:'event_msg',payload:{type:'task_complete'}},{type:'unrelated',extra:'x'.repeat(140000)}]
  writeFileSync(file,rows.map(x=>JSON.stringify(x)).join('\n')+'\n')
  execFileSync('/usr/bin/sqlite3',[join(home,'.codex/state_5.sqlite'),`create table threads(id,cwd,rollout_path,source,title,name,originator,archived);
    insert into threads values('${sid}','${home}','${file}','desktop','sample','sample','Codex Desktop',0)`])
  const worker=readFileSync(new URL('../src/core/nodes/ssh-session-worker.mjs',import.meta.url),'utf8')
  function query(request,locked){
    const mocked=worker.replaceAll("process.platform==='darwin'","true").replaceAll("command('/usr/sbin/ioreg',['-n','Root','-d1'])",JSON.stringify(locked?'"CGSSessionScreenIsLocked"=Yes':''))
    const code=[readerSource,bounded.toString(),'const workerSource="",remoteTask=async()=>({locked:true})',mocked,'await serveSession('+JSON.stringify({device:'mac',root:home,desktop:true,nativeIndex:true,request})+')'].join('\n')
    return JSON.parse(execFileSync(process.execPath,['--input-type=module'],{input:code,env:{HOME:home,PATH:bin},timeout:5000,encoding:'utf8'}))
  }
  const target=query({operation:'discover'},true).items[0].id
  const read=locked=>query({operation:'observe',id:target},locked)
  const before=read(false),locked=read(true)
  assert.equal(before.capability,'desktop')
  assert.equal(locked.capability,'locked')
  assert.deepEqual(locked.events,before.events)
  assert.equal(locked.consumer,'unavailable')
  assert.deepEqual(locked.controls,[])
  for(const page of [before,locked]){
    const response=query({operation:'execute',id:target,binding:page.binding,action:'add',last:page.events.at(-1).uid,busy:page.busy,text:'fixture'},true)
    assert.equal(response.reason,'screen_locked')
    assert.equal(response.delivery,'rejected')
  }
  assert.equal(read(false).capability,'desktop')
})
