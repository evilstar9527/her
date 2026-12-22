// Real Codex binaries, temporary home, no account, loopback model fixture only.
import {spawn,execFileSync} from 'node:child_process'
import {createServer} from 'node:http'
import {mkdirSync,mkdtempSync,writeFileSync,existsSync,realpathSync} from 'node:fs'
import {setTimeout as wait} from 'node:timers/promises'
import {sessionProgram} from '../../src/core/nodes/ssh-sessions.mjs'
import {codexRpc} from '../../src/tasks/session-adapter/rpc.mjs'
import {queueMessageId} from '../../src/tasks/session-adapter/flight.mjs'
import {activateDesktop,queueCodex,codexOwner} from '../../src/core/nodes/codex-control.mjs'
import assert from 'node:assert/strict'

// One event-driven probe, no login item or sleep assertion. Never touch a
// user's threads, even if the screen unlocks while this runs.
const realLock=process.argv.includes('--on-lock')
const locked=()=>execFileSync('/usr/sbin/ioreg',['-n','Root','-d1'],{encoding:'utf8',timeout:2000}).includes('"CGSSessionScreenIsLocked"=Yes')
if(realLock){
  assert.ok(['--stdio','--worker','--beta'].every(x=>process.argv.includes(x)))
  if(!locked())await new Promise(resolve=>{
    const listener=spawn(process.env.HOME+'/.her/mac-link/mac-screen',[],{stdio:['pipe','pipe','ignore']})
    const timer=setTimeout(()=>{listener.kill();console.log('expired');process.exit(0)},86400000)
    const check=()=>{
      if(!locked())return
      listener.stdout.removeListener('data',check)
      clearTimeout(timer);listener.kill();resolve()
    }
    listener.on('exit',()=>{if(!listener.killed)process.exit(1)})
    listener.stdout.on('data',check)
    console.log('armed',new Date().toISOString())
    check()
  })
  console.log('locked',new Date().toISOString())
}
const root=realpathSync(mkdtempSync('/tmp/companion-codex-'))
const exe=process.argv[2]||'codex',socket=root+'/control.sock'
const env={HOME:root,CODEX_HOME:root+'/.codex',PATH:process.env.PATH}
const options={env,cwd:root,timeout:12000,encoding:'utf8'}
const inputs=[]
const model=createServer(async(req,res)=>{
  let raw=''
  for await(const c of req)raw+=c
  if(!req.url.endsWith('/responses')){res.writeHead(404);res.end();return}
  inputs.push(raw)
  const id='r'+inputs.length
  res.writeHead(200,{'Content-Type':'text/event-stream'})
  const emit=x=>res.write('data: '+JSON.stringify(x)+'\n\n')
  emit({type:'response.created',response:{id,status:'in_progress'}})
  await wait(process.argv.includes('--cancel')&&inputs.length===1?5500:1800)
  emit({type:'response.output_item.done',output_index:0,item:{type:'message',id:'msg'+id,role:'assistant',phase:'final_answer',content:[{type:'output_text',text:'OK'}]}})
  emit({type:'response.completed',response:{id,status:'completed'}})
  res.end()
})
await new Promise(resolve=>model.listen(0,'127.0.0.1',resolve))
mkdirSync(env.CODEX_HOME)
writeFileSync(env.CODEX_HOME+'/config.toml',`model = "gpt-5"
model_provider = "fixture"
approval_policy = "never"
sandbox_mode = "read-only"
[model_providers.fixture]
name = "Fixture"
base_url = "http://127.0.0.1:${model.address().port}/v1"
wire_api = "responses"
`)
const stdio=process.argv.includes('--stdio')
const proc=stdio?null:spawn(exe,['app-server','--listen','unix://'+socket],{env,cwd:root,stdio:'ignore'})
let detached
const log=[]
const rpc=(fn)=>codexRpc(fn,26000,m=>log.push(m.method),stdio?undefined:socket,{bin:exe,env,cwd:root})
try{
 for(let i=0;!stdio&&i<120&&!existsSync(socket);i++)await wait(50)
 if(!stdio)assert.ok(existsSync(socket))
 await rpc(async({req})=>{
   const {thread}=await req('thread/start',{cwd:root,approvalPolicy:'never',sandbox:'read-only'})
   const sid=thread.id
   detached=sid
   const {turn}=await req('turn/start',{threadId:sid,input:[{type:'text',text:'fixture first'}]})
   for(let i=0;i<50&&!inputs.length;i++)await wait(80)
   console.log('local model calls',inputs.length)
   if(!stdio){
     const owner=await codexOwner(codexRpc,socket,sid)
     console.log('second client same active turn',owner?.turn===turn.id)
     assert.equal(owner?.turn,turn.id)
     await codexOwner(codexRpc,socket,sid,{...owner,action:'add',clientUserMessageId:queueMessageId('steer'),text:'fixture steer'})
   }
   if(process.argv.includes('--cancel')){
     const options={bin:process.argv[3],env,cwd:root}
     const check=r=>queueCodex(codexRpc,sid,{key:'cancel',text:'fixture cancel',deadline:Date.now()+8000,...r},options)
     const q=await check({})
     assert.equal(q.delivery,'queued')
     const r={operation:'queueCheck',queueId:q.queueId}
     assert.equal((await check(r)).state,'waiting')
     assert.equal((await check({...r,cancel:true})).state,'cancelled')
     assert.equal((await check(r)).state,'absent')
     console.log('native queue add, lookup, cancel verified')
   }
   if(process.argv.includes('--idle'))await wait(2800)
   // The isolated server identifies itself as companion. Substitute ONLY the
   // index label and the screen signal. Use real transcript, IPC and queue.
   let verify
   if(process.argv.includes('--worker')){
     let program=sessionProgram(true)
       .replaceAll("indexed?.originator==='Codex Desktop'","indexed?.originator==='companion'")
     if(!realLock)program=program.replaceAll("command('/usr/sbin/ioreg',['-n','Root','-d1'])",JSON.stringify('"CGSSessionScreenIsLocked"=Yes'))
     const call=request=>{
       const profile={root,desktop:true,nativeIndex:true,device:'mac',queueBin:process.argv[3],request}
       return JSON.parse(execFileSync(process.execPath,['--input-type=module'],{...options,input:program+'\nawait serveSession('+JSON.stringify(profile)+')'}))
     }
     const id=call({operation:'discover'}).items[0].id
     const read=()=>call({id,operation:'observe'})
     const page=read()
     assert.ok(page.screenLocked&&page.controls.includes('queue'))
     assert.equal(page.consumer,'present')
     if(process.argv.includes('--idle')){
       assert.equal(page.busy,false)
       assert.deepEqual(page.controls,['queue'])
       console.log('idle desktop writer: queue only')
     }
     const r={id,operation:'execute',action:'queue',busy:page.busy,binding:page.binding,last:page.events.at(-1).uid,
       key:sid,text:'fixture queue',deadline:Date.now()+8000}
     assert.equal(call(r).delivery,'queued')
     verify=()=>assert.equal(read().events.find(x=>x.text==='fixture queue').clientId,queueMessageId(sid))
   }else if(process.argv.includes('--beta')){
     const reply=await queueCodex(codexRpc,sid,{key:sid,text:'fixture queue',deadline:Date.now()+8000},{bin:process.argv[3],env,cwd:root})
     assert.equal(reply.delivery,'queued')
   }else{
     const reply=execFileSync(process.argv[3]||exe,['queue','--thread',sid,'--message','fixture queue'],options)
     console.log('queue exit 0',reply.replaceAll(sid,'<test>').slice(0,140))
   }
   let seen=[],messages=[]
   for(let i=0;i<25;i++){
     await wait(400)
     const page=await req('thread/items/list',{threadId:sid,limit:50,sortDirection:'desc'})
     messages=page.data.filter(x=>x.item?.type==="userMessage")
     seen=page.data.map(x=>x.item??x).filter(x=>x.type==='userMessage').map(x=>x.content?.[0]?.text)
     if(seen.includes('fixture queue')&&inputs.some(x=>x.includes('fixture queue')))break
   }
   console.log({seen,requests:inputs.length,steered:inputs.some(x=>x.includes('fixture steer')),queued:inputs.some(x=>x.includes('fixture queue')),turns:log.filter(x=>x==='turn/started').length})
   verify?.()
   if(realLock)assert.ok(locked())
   assert.ok(inputs.some(x=>x.includes('fixture queue')))
   assert.notEqual(messages[0].turnId,turn.id)
   assert.equal(messages.at(-1).turnId,turn.id)
   if(!stdio){
     assert.equal(messages[1].turnId,turn.id)
     assert.equal(messages[1].item.clientUserMessageId??messages[1].item.clientId,queueMessageId('steer'))
   }
   if(process.argv.includes('--beta'))assert.equal(messages[0].item.clientUserMessageId??messages[0].item.clientId,queueMessageId(sid))
   if(!stdio&&process.argv.includes('--beta')){
     const row={uid:messages[0].item.id,role:'user'}
     await codexOwner(codexRpc,socket,sid,undefined,[row])
     assert.equal(row.clientId,queueMessageId(sid))
   }
   assert.deepEqual(seen.sort(),['fixture first','fixture queue',...(stdio?[]:['fixture steer'])])
   assert.equal(log.filter(x=>x==='turn/started').length,2)
   if(process.argv.includes('--activate')||process.argv.includes('--detached')){
     for(let i=0;i<60&&log.filter(x=>x==='turn/completed').length<2;i++)await wait(100)
     assert.equal(log.filter(x=>x==='turn/completed').length,2)
   }
 })
 if(process.argv.includes('--activate')){
   // Substitute the OS URL handler only. Never open a real desktop thread.
   assert.ok(stdio)
   await wait(800)
   const sid=detached,options={bin:process.argv[3],env,cwd:root}
   let done,loaded,opening,opens=0
   const hold=new Promise(resolve=>{done=resolve})
   const command=(bin,args)=>{
     if(bin==='/bin/ps')return '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT'
     assert.equal(bin,'/usr/bin/open')
     assert.deepEqual(args,['-g','-b','com.openai.codex','codex://threads/'+sid])
     opens++
     opening=rpc(async({req})=>{
       const {thread}=await req('thread/resume',{threadId:sid})
       loaded=thread.id===sid
       await hold
     })
   }
   try{
     const activate=()=>activateDesktop({sid,receiver:()=>loaded?'present':'missing',deadline:Date.now()+7000,rpc:codexRpc,command,options})
     assert.equal((await activate()).state,'ready')
     assert.equal((await activate()).state,'ready')
     assert.equal(opens,1)
     assert.equal(inputs.length,2)
     const q=await queueCodex(codexRpc,sid,{key:'activated',text:'after activation',deadline:Date.now()+6000},options)
     assert.equal(q.delivery,'queued')
     const queuedAt=Date.now()
     for(let i=0;i<70&&inputs.length===2;i++)await wait(300)
     console.log('reloaded consumer latency ms',Date.now()-queuedAt)
     assert.ok(inputs[2]?.includes('after activation'))
     console.log('isolated owner reloaded once; no implicit submit; explicit native queue consumed')
   }finally{done();await opening}
 }
 if(process.argv.includes('--detached')){
   assert.ok(stdio)
   await wait(800)
   const threadId=detached,key='orphan',opts={bin:process.argv[3],env,cwd:root}
   const check=r=>queueCodex(codexRpc,threadId,{key,text:'fixture offline',deadline:Date.now()+8000,...r},opts)
   const q=await check({})
   assert.equal(q.delivery,'queued')
   await wait(1500)
   const lookup={operation:'queueCheck',queueId:q.queueId}
   assert.equal((await check(lookup)).state,'waiting')
   assert.equal(inputs.length,2)
   console.log('no owner: queued, no model execution')
   await rpc(async({req})=>{
     await req('thread/resume',{threadId,excludeTurns:true})
     for(let i=0;i<24&&inputs.length<3;i++)await wait(400)
     const status=await check(lookup)
     if(inputs.length===2){
       assert.equal(status.state,'waiting')
       assert.equal((await check({...lookup,cancel:true})).state,'cancelled')
       assert.equal((await check(lookup)).state,'absent')
       console.log('owner returned, still pending: verified explicit cancellation')
     }else{
       assert.ok(inputs[2]?.includes('fixture offline'))
       assert.equal(status.state,'absent')
       console.log('owner returned: original message consumed')
     }
   })
 }
 if(realLock)console.log('verified during lock',new Date().toISOString())
}finally{proc?.kill('SIGKILL');model.closeAllConnections();model.close()}
