import '../scripts/test-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {realpathSync,mkdirSync,writeFileSync,readFileSync,mkdtempSync,appendFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {readerSource,controlClaude} from '../src/tasks/session-stream.mjs'
import {bounded} from '../src/core/nodes/session-provider.mjs'

const source=readFileSync(new URL('../src/core/nodes/ssh-session-worker.mjs',import.meta.url),'utf8')
test('SSH history only returns scoped conversations and rejects stale or active transcripts before dispatch',()=>{
  const home=mkdtempSync(join(realpathSync(tmpdir()),'node-history-'))
  const root=join(home,'work'),outside=root+'-other',cli=join(home,'bin')
  for(const path of [root,outside,cli])mkdirSync(path)
  // No real executor can run in this fixture.
  for(const name of ['claude','codex'])writeFileSync(join(cli,name),'#!/bin/sh\nexit 1\n',{mode:0o700})
  function query(request,includeHome=false){
    const code=[readerSource,controlClaude.toString(),bounded.toString(),source,'await serveSession('+JSON.stringify({root,device:'test',request,includeHome})+')'].join('\n')
    return JSON.parse(execFileSync(process.execPath,['--input-type=module'],{
      input:code,env:{HOME:home,PATH:cli},timeout:5000,encoding:'utf8'}))
  }
  function fixture(kind,cwd){
    const sid=randomUUID()
    const dir=join(home,kind==='claude'?'.claude/projects/mock':'.codex/sessions/2026/01/01')
    mkdirSync(dir,{recursive:true})
    const file=join(dir,sid+'.jsonl')
    const rows=kind==='claude'?[
      {type:'user',sessionId:sid,cwd,uuid:'a',message:{content:'question'}},
      {type:'assistant',sessionId:sid,cwd,uuid:'b',message:{stop_reason:'end_turn',content:[{type:'text',text:'answer'}]}}
    ]:[
      {type:'session_meta',payload:{id:sid,cwd}},
      {type:'event_msg',payload:{type:'item_completed',item:{type:'UserMessage',id:'a',content:[{text:'question'}]}}},
      {type:'event_msg',payload:{type:'item_completed',item:{type:'AgentMessage',id:'b',content:[{text:'answer'}]}}},
      {type:'event_msg',payload:{type:'task_complete'}}
    ]
    writeFileSync(file,rows.map(x=>JSON.stringify(x)).join('\n')+'\n')
    return {file,sid}
  }
  const fixtures={}
  for(const kind of ['claude','codex']){
    fixtures[kind]=fixture(kind,root)
    fixture(kind,outside)
  }
  const homeSession=fixture('claude',home)
  const claude=fixtures.claude
  const rename=row=>appendFileSync(claude.file,JSON.stringify({sessionId:claude.sid,...row})+'\n')
  rename({type:'ai-title',aiTitle:'自动总结'})
  const name=()=>query({operation:'discover'}).items.find(x=>x.agent==='Claude').name
  assert.equal(name(),'自动总结')
  rename({type:'custom-title',customTitle:'手动命名'})
  rename({type:'ai-title',aiTitle:'下次总结'})
  assert.equal(name(),'手动命名')
  assert.equal(query({operation:'discover'},true).items.length,3)
  const {items}=query({operation:'discover'})
  assert.equal(items.length,2)
  assert.ok(items.every(x=>x.repository==='work'))
  for(const {id} of items){
    const kind=id.split(':')[0],{file,sid}=fixtures[kind]
    const page=query({operation:'observe',id})
    assert.deepEqual(page.events.map(e=>e.text),['question','answer'])
    assert.ok(page.controls.includes('resume'))
    appendFileSync(file,'\n')
    assert.equal(query({operation:'execute',id,binding:page.binding,busy:false,last:page.events.at(-1).uid,action:'resume',text:'next'}).error,'stale')
    appendFileSync(file,JSON.stringify(kind==='codex'?{type:'event_msg',payload:{type:'task_started'}}:
      {type:'user',sessionId:sid,cwd:root,uuid:'c',message:{content:'next'}})+'\n')
    const busy=query({operation:'observe',id})
    assert.deepEqual(busy.controls,[])
    assert.equal(query({operation:'execute',id,binding:busy.binding,busy:true,action:'pause',text:'pause'}).error,'stale')
  }

  const cx=items.find(x=>x.agent==='Codex').id
  const original=query({operation:'observe',id:cx})
  const log=payload=>appendFileSync(fixtures.codex.file,JSON.stringify({type:'event_msg',payload})+'\n')
  log({type:'turn_aborted',turn_id:'t1',reason:'interrupted'})
  log({type:'task_started',turn_id:'t2'})
  log({type:'task_complete',turn_id:'t2',last_agent_message:'final only'})
  log({type:'task_started',turn_id:'t3'})
  log({type:'item_completed',item:{type:'AgentMessage',id:'final',content:[{text:'complete'}]}})
  log({type:'task_complete',turn_id:'t3',last_agent_message:'complete'})
  const complete=query({operation:'observe',id:cx})
  assert.equal(complete.historyId,original.historyId)
  assert.notEqual(complete.binding,original.binding)
  assert.deepEqual(complete.events.slice(2).map(x=>[x.role,x.text]),[
    ['status','本轮已中断'],['assistant','final only'],['assistant','complete']])
  const paused=fixtures.claude
  appendFileSync(paused.file,JSON.stringify({type:'user',sessionId:paused.sid,cwd:root,uuid:'d',interruptedByCancel:true,message:{content:'cancel'}})+'\n')
  assert.deepEqual(query({operation:'observe',id:items.find(x=>x.agent==='Claude').id}).controls,['add','resume'])

  appendFileSync(paused.file,JSON.stringify({type:'user',sessionId:paused.sid,cwd:root,uuid:'e',message:{content:'new'}})+'\n'+JSON.stringify({type:'cost-state',sessionId:paused.sid})+'\n')
  assert.deepEqual(query({operation:'observe',id:items.find(x=>x.agent==='Claude').id}).controls,['add','resume'])
  const bin=join(home,'.local/bin'),registry=join(home,'.claude/sessions')
  mkdirSync(bin,{recursive:true})
  mkdirSync(registry,{recursive:true})
  writeFileSync(join(registry,process.pid+'.json'),JSON.stringify({pid:process.pid,sessionId:homeSession.sid}))
  writeFileSync(join(bin,'herdr-core'),`#!/bin/sh
case "$1" in
ls) echo '{"terminals":[{"address":"t1","agent":"claude-code"}]}' ;;
get) echo '{"address":"t1","state":"live","cwd":"${home}","foreground":{"pid":${process.pid}},"created_ms":1,"turn":7,"status":{"app":"claude-code","state":"working"}}' ;;
interrupt) echo '{"outcome":"stopped"}' ;;
*) exit 1 ;;
esac
`,{mode:0o700})
  assert.equal(query({operation:'discover'}).items.length,2)
  const list=query({operation:'discover'},true).items
  assert.equal(list.length,3)
  const {id}=list.find(x=>x.id.startsWith('herdr:'))
  const page=query({operation:'observe',id},true)
  assert.deepEqual(page.controls,['add','redirect','pause'])
  const payload={id,action:'pause',text:'pause',operation:'execute',binding:page.binding,busy:true,turn:7,last:page.events.at(-1).uid}
  assert.equal(query({...payload,turn:6},true).error,'stale')
  assert.match(query(payload,true).receipt,/中断/)
})

import {codexOwner} from '../src/core/nodes/codex-control.mjs'
test('Codex 只控制原持有者，换方向须确认同一轮中断',async()=>{
  let loaded=false,status='inProgress',interrupt=false
  const ops=[]
  const rpc=fn=>fn({waitFor:async()=>{},req:async(method,args)=>{
    if(method==='thread/loaded/list')return {data:loaded?['sid']:[]}
    if(method==='thread/turns/list')return {data:[{id:'one',status}]}
    ops.push(method)
    if(method==='turn/steer')return {turnId:'one'}
    if(method==='turn/interrupt'&&interrupt)status='interrupted'
    if(method==='turn/start')return {turn:{id:'two'}}
  }})
  const run=change=>codexOwner(rpc,'socket','sid',change)
  assert.equal(await run(),null)
  loaded=true
  const base={...await run(),text:'update',action:'redirect'}
  await assert.rejects(run({...base,turn:'old'}))
  await run({...base,action:'add'})
  await run(base)
  assert.deepEqual(ops,['turn/steer','turn/interrupt'])
  interrupt=true
  await run(base)
  assert.deepEqual(ops.slice(-2),['turn/interrupt','turn/start'])
})

import {desktopControl,terminalControl} from '../src/core/nodes/client-control.mjs'

test('desktop sends to the verified thread immediately, never clicks Queue or overwrites drafts',async()=>{
  let draft='',title='subject',actions=[],running=true
  const request={busy:true,action:'add',text:'change direction'}
  const call=(tool,args)=>{
    if(tool==='list_apps')return {apps:[{running:true,active:true,bundle_id:'com.openai.codex',pid:18}]}
    if(tool==='list_windows')return {windows:[{pid:18,window_id:71,title,layer:0}]}
    if(tool==='get_window_state')return {window_title:title,snapshot_id:'s1',tree_markdown:[
      '- [1] AXStaticText = "previous"',
      '- [2] AXTextArea "Work with Codex"'+(draft?' = '+JSON.stringify(draft):'')+' [actions=[press]]',
      draft?'- [3] AXButton "Send"':running?'- [4] AXButton "Stop"':''].join('\n')}
    assert.equal(tool,'run_steps')
    const step=args.steps[0]
    assert.equal(step.args.window_id,71)
    assert.equal(step.args.element_token,running?'s1:4':draft?'s1:3':'s1:2')
    actions.push(step.tool)
    if(step.tool==='type_text')draft=step.args.text
    else running=false
    return {executed:1}
  }
  const go=()=>desktopControl({call,request,title,anchor:'previous',check(){}})
  assert.equal((await go()).delivery,'rejected')
  assert.deepEqual(actions,[])
  request.action='redirect'
  await go()
  assert.deepEqual(actions,['click','type_text','click'])
  actions=[]
  running=true
  draft='existing'
  await assert.rejects(go())
  assert.deepEqual(actions,[])
})

test('Claude terminal refuses command input and verifies ownership again before Enter',async()=>{
  let entered=false,draft=''
  const run=(_,args)=>{
    if(args[0]==='capture-pane')return '❯ '+draft
    if(args.includes('-l'))draft=args.at(-1)
    if(args.includes('Enter'))entered=true
  }
  const go=text=>terminalControl({run,pane:'%1',request:{busy:false,action:'add',text},identity(){
    if(draft)throw Error('owner changed')
    return {busy:false}
  }})
  await assert.rejects(go('/exit'))
  await assert.rejects(go('send this'),/owner changed/)
  assert.equal(entered,false)
})
