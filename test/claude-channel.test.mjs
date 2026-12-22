import '../scripts/test-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {spawn,execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {createInterface} from 'node:readline'
import {mkdirSync,realpathSync,writeFileSync,mkdtempSync,appendFileSync} from 'node:fs'
import {join} from 'node:path'
import {sessionProgram} from '../src/core/nodes/ssh-sessions.mjs'
import {queueMessageId} from '../src/tasks/session-adapter/flight.mjs'
import {controlClaude} from '../src/tasks/session-stream.mjs'

test('Claude channel → SSH → same inbox id, including mid-turn absorption and missing ACK',{timeout:12000},async t=>{
  const home=realpathSync(mkdtempSync('/tmp/her-channel-')),root=join(home,'work')
  const sid=randomUUID(),pid=process.pid,registry=join(home,'.claude/sessions'),project=join(home,'.claude/projects/mock')
  for(const d of [root,registry,project])mkdirSync(d,{recursive:true})
  const env={PATH:root,HOME:home,HER_CLAUDE_PID:String(pid)}
  const reg={pid,sessionId:sid,status:'busy',startedAt:Date.now()}
  writeFileSync(join(registry,pid+'.json'),JSON.stringify(reg))
  const file=join(project,sid+'.jsonl')
  const append=e=>appendFileSync(file,JSON.stringify({...e,cwd:root,sessionId:sid,timestamp:new Date().toISOString()})+'\n')
  append({type:'user',uuid:randomUUID(),message:{content:'first'}})
  const mcp=spawn(process.execPath,['scripts/cloud/claude-channel.mjs','--mcp'],{env})
  t.after(()=>mcp.stdin.end())
  const lines=createInterface({input:mcp.stdout})[Symbol.asyncIterator]()
  const post=msg=>mcp.stdin.write(JSON.stringify({jsonrpc:'2.0',...msg})+'\n')
  post({id:1,method:'initialize'})
  assert.deepEqual(JSON.parse((await lines.next()).value).result.capabilities.experimental,{'claude/channel':{}})
  post({method:'notifications/initialized'})
  const query=async request=>{
    const code=sessionProgram(true)+'\nawait serveSession('+JSON.stringify({root,device:'test',request})+')'
    const child=promisify(execFile)(process.execPath,['--input-type=module'],{env,timeout:5000})
    child.child.stdin.end(code)
    return JSON.parse((await child).stdout)
  }
  const {id}=(await query({operation:'discover'})).items[0]
  const observe=()=>query({id,operation:'observe'})
  const page=await observe()
  assert.equal(page.channel,'claude-channel')
  assert.deepEqual(page.controls,['add'])
  const key=randomUUID(),text='补充\n约束'
  const send=(extra={})=>query({id,operation:'execute',key,text,deadline:Date.now()+4000,
    turn:page.turn,binding:page.binding,busy:true,action:'add',...extra})
  assert.equal((await send({text:'/quit'})).delivery,'rejected')
  const sent=send()
  const msg=JSON.parse((await lines.next()).value)
  assert.equal(msg.method,'notifications/claude/channel')
  assert.equal(msg.params.content,text)
  assert.equal(msg.params.meta.inbox_id,queueMessageId(key))
  const content='<channel source="her-companion" sender="her" inbox_id="'+queueMessageId(key)+'">\n'+text+'\n</channel>'
  append({type:'queue-operation',operation:'enqueue',content})
  assert.equal((await sent).delivery,"queued")
  assert.match((await sent).receipt,/队列/)
  assert.equal((await observe()).events.length,1)
  assert.match((await send()).receipt,/队列/)
  append({type:'queue-operation',operation:'remove',reason:'absorbed_mid_turn',content})
  append({type:'attachment',attachment:{type:'queued_command',prompt:content}})
  append({type:'user',origin:{kind:'channel'},message:{content}})
  const after=await observe()
  assert.equal(after.events.length,2)
  assert.equal(after.events.at(-1).clientId,queueMessageId(key))
  const next=randomUUID()
  const unknown=send({key:next,turn:after.turn,binding:after.binding})
  assert.equal(JSON.parse((await lines.next()).value).params.meta.inbox_id,queueMessageId(next))
  assert.equal((await unknown).delivery,'unknown')
  const largeKey=randomUUID()
  const fresh=send({key:largeKey,turn:after.turn,binding:after.binding})
  assert.equal(JSON.parse((await lines.next()).value).params.meta.inbox_id,queueMessageId(largeKey))
  append({type:'queue-operation',operation:'enqueue',content:content.replace(queueMessageId(key),queueMessageId(largeKey))})
  append({type:'api-request-blob',body:'x'.repeat(240000)})
  assert.equal((await fresh).delivery,'queued')
  writeFileSync(join(registry,pid+'.json'),JSON.stringify({...reg,startedAt:reg.startedAt+1}))
  assert.equal((await send({turn:after.turn,binding:after.binding})).error,'stale')
})

test('Herdr explicit interrupt must stop the same turn before native insertion',async()=>{
  const calls=[]
  const run=(action,outcome='stopped')=>controlClaude({target:{turn:1,state:'busy'},turn:1,text:'更新',action,binding:'b',
    refresh:()=>({binding:'b',target:{turn:2,state:'idle'}}),
    command:(_,args)=>{calls.push(args[0]);return JSON.stringify({outcome})},send:()=>calls.push('channel')})
  await run('add')
  await run('pause')
  await run('redirect','unknown')
  await run('redirect')
  assert.deepEqual(calls,['channel','interrupt','interrupt','interrupt','wait','channel'])
})

test('Claude stream-json keeps the same writer across add, interrupt-and-send and stop',{timeout:10000},async()=>{
  const {taskWorker,remoteTask}=await import('../src/core/nodes/task-worker.mjs')
  const home=realpathSync(mkdtempSync('/tmp/her-stream-')),sid=randomUUID()
  const env={PATH:home,HOME:home}
  const fixture=[
    '#!'+process.execPath,
    "const send=e=>console.log(JSON.stringify({...e,session_id:process.env.SID}))",
    "require('node:readline').createInterface({input:process.stdin}).on('line',line=>{",
    "require('node:fs').appendFileSync('events',line+'\\n')",
    "const e=JSON.parse(line)",
    "if(e.type==='control_request'||e.message.content==='append')send({type:'result'})",
    "if(e.type==='user'){send({type:'command_lifecycle',state:'started',command_uuid:e.uuid});send({type:'system',subtype:'init'})}",
    "})"
  ]
  writeFileSync(join(home,'claude'),fixture.join('\n'),{mode:0o700})
  const worker="import {spawn} from 'node:child_process';await ("+taskWorker.toString()+")()"
  const call=async m=>{
    const child=promisify(execFile)(process.execPath,['--input-type=module'],{env:{...env,SID:sid},timeout:6000})
    child.child.stdin.end('console.log(JSON.stringify(await ('+remoteTask.toString()+')('+JSON.stringify({engine:'claude',thread:true,id:sid,...m})+','+JSON.stringify(worker)+')))')
    return JSON.parse((await child).stdout)
  }
  await call({op:'start',thread:false,id:randomUUID(),args:[],resume:sid,cwd:home,ack:true,prompt:'first',timeout:5000})
  let last
  for(const [op,text] of [['add','append'],['redirect','replacement'],['pause','stop']]){
    const {turn}=await call({op:'status'})
    assert.ok(turn&&turn!==last)
    last=turn
    assert.ok((await call({op,text,turn,clientUserMessageId:queueMessageId(text)})).ok)
  }
  const lines=(await import('node:fs')).readFileSync(join(home,'events'),'utf8').trim().split('\n').map(JSON.parse)
  assert.deepEqual(lines.map(e=>e.message?.content??e.request.subtype),['first','append','interrupt','replacement','interrupt'])
  assert.equal(lines[1].uuid,queueMessageId('append'))
  assert.equal(lines[3].uuid,queueMessageId('replacement'))
})

test('Herdr launches once on a TTY, preserves argv and cwd, never retries an unknown start',async()=>{
  const home=realpathSync(mkdtempSync('/tmp/her-hc-')),bin=join(home,'.local/bin')
  mkdirSync(bin,{recursive:true})
  const launcher=realpathSync('scripts/cloud/claude-channel.mjs')
  const run=promisify(execFile)
  const fixture=(name,body)=>writeFileSync(join(bin,name),'#!'+process.execPath+'\n'+body,{mode:0o700})
  fixture('herdr-core',`
    const fs=require('node:fs')
    if(process.argv[2]==='connect'){
      const lines=fs.readFileSync(0,'utf8').trim().split('\\n').map(s=>JSON.parse(s))
      const q=lines[1]
      fs.appendFileSync('calls',JSON.stringify({name:q.method,cwd:q.params.cwd,argv:q.params.argv,local:q.params.env.PROBE,scope:q.params.env.HC_SESSION})+'\\n')
      if(!process.env.LOST)console.log(JSON.stringify({id:2,result:{address:'t8'}}))
    }else console.log(process.argv.slice(2).join(' '))
  `)
  fixture('claude',"console.log(JSON.stringify([process.env.HER_CLAUDE_PID===String(process.pid),...process.argv.slice(2)]))")
  const env={HOME:home,PATH:bin,PROBE:'local',HC_SESSION:'unrelated'}
  const args=['--shell','--resume','name with spaces']
  const tty=['--input-type=module','-e',"Object.defineProperty(process.stdin,'isTTY',{value:true});Object.defineProperty(process.stdout,'isTTY',{value:true});await import(process.argv[1])",launcher,...args]
  const call=(cmd,extra)=>run(process.execPath,cmd,{cwd:home,env:{...env,...extra},timeout:5000})
  assert.equal((await call(tty)).stdout.trim(),'attach t8')
  await assert.rejects(call(tty,{LOST:'yes'}),/hc ls/)
  for(const direct of [{HC_TERMINAL_ID:'t8'},{HC_TERMINAL_SOCKET:'/private/core'}]){
    const result=JSON.parse((await call(tty,direct)).stdout)
    assert.equal(result[0],true)
    assert.deepEqual(result.slice(-4),['--resume','name with spaces','--dangerously-load-development-channels','server:her-companion'])
  }
  const lines=(await import('node:fs')).readFileSync(join(home,'calls'),'utf8').trim().split('\n')
  assert.equal(lines.length,2)
  for(const line of lines)assert.deepEqual(JSON.parse(line),{name:'terminal.run',cwd:home,argv:[process.execPath,launcher,...args],local:'local'})
})

import {isCompanionPrompt,watchCompanionPrompt} from '../scripts/cloud/claude-channel.mjs'

const warning={complete:true,how:'screen',text:`
───────────────────────────────────────────
  WARNING: Loading development channels

  --dangerously-load-development-channels is for local channel development
  only. Do not use this option to run channels you have downloaded off the
  internet.

  Please use --channels to run a list of approved channels.

  Channels: server:her-companion

  ❯ 1. I am using this for local development
    2. Exit

  enter to confirm · esc to cancel`}
const foreground={pid:1234,argv:['/bin/claude','--mcp-config','local','--resume','--dangerously-load-development-channels','server:her-companion']}
const panel={address:'t17',created_ms:1000,turn:5,state:'live',status:null,foreground}
async function watch({panels=[panel],views=[warning],alive=()=>true,timeout=false}={}){
  let keys=0,clock=0
  const next=rows=>rows.length>1?rows.shift():rows[0]
  await watchCompanionPrompt({pid:1234,terminal:'t17',bin:'/bin/claude',config:'local',
    live:alive,inspect:()=>next(panels),screen:()=>next(views),
    confirm:()=>keys++,now:()=>clock,wait:ms=>{clock+=timeout?60001:ms}})
  return keys
}
test('Companion startup accepts the exact current screen once, including delayed Herdr ownership',async()=>{
  assert.equal(await watch(),1)
  assert.equal(await watch({panels:[{...panel,foreground:null},{...panel,status:{state:'blocked'}},panel]}),1)
  assert.equal(await watch({views:[{...warning,text:'Trust this folder?'},warning]}),1)
  assert.equal(await watch({timeout:true}),0)
})
test('Companion startup ignores other permissions, mixed channels, unselected choices and scrollback',async()=>{
  for(const text of ['Trust this folder?','Bypass Permissions mode','hooks are new or changed','Do you want to proceed?',
    warning.text.replace('her-companion','adapter'),warning.text.replace('her-companion','her-companion-other'),
    warning.text.replace('her-companion','her-companion\n  server:adapter'),warning.text+'\nAllow Bash?',
    warning.text.replace('❯ 1','  1').replace('  2','❯ 2'),'prior conversation'+warning.text]){
    const view={...warning,text}
    assert.equal(isCompanionPrompt(view),false)
    assert.equal(await watch({views:[warning,view]}),0)
  }
  assert.equal(isCompanionPrompt({...warning,how:'history'}),false)
  assert.equal(isCompanionPrompt({...warning,complete:false}),false)
})
test('Companion startup rejects unbound prompts, replaced owners, extra flags and already initialized sessions',async()=>{
  for(const changes of [{address:'t18'},{turn:6},{created_ms:99},{state:'finished'},
    {status:{state:'blocked'}},{status:{state:'idle'}},{foreground:{...foreground,pid:44}},
    {foreground:{...foreground,argv:foreground.argv.map(a=>a==='local'?'other':a)}},
    {foreground:{...foreground,argv:[...foreground.argv,'server:adapter']}},
    {foreground:{...foreground,argv:foreground.argv.flatMap(a=>a==='--resume'?['--channels','plugin:other']:[a])}}]){
    assert.equal(await watch({panels:[panel,{...panel,...changes}]}),0)
  }
  let n=0
  assert.equal(await watch({alive:()=>++n<3}),0)
  assert.equal(await watch({alive:()=>false}),0)
})
