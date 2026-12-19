import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter,once} from 'node:events'
import {randomUUID} from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {spawnSync} from 'node:child_process'
import {createRequire} from 'node:module'
import {companionCore} from '../src/core/mobile.mjs'
import {relay} from '../src/channels/voice/call.mjs'
import {serve} from '../src/core/transport.mjs'
import {screens} from '../src/tools/mobile/screen.mjs'

const file=()=>path.join(process.env.HER_HOME,randomUUID()+'.json')
const tick=()=>new Promise(r=>setImmediate(r))
function socket(){
  return Object.assign(new EventEmitter(),{readyState:1,sent:[],send(x){this.sent.push(x)},close:assert.fail,
    terminate(){this.readyState=3;this.emit('close',1006)}})
}
function call(memory,screen,core){
  const phone=socket(), cloud=socket(),spoken=[]
  relay(phone,cloud,memory,async text=>{spoken.push(text);return Buffer.from([1,2])},
    x=>x['用户 最新发言'].includes('地图')?'phone':'reply',screen,core)
  const emit=(type,data)=>cloud.emit('message',JSON.stringify({type,...data}))
  emit('session.updated',{provider:'doubao'})
  phone.emit('message','screen:v6',false)
  return {phone,spoken,hangup(){phone.emit('close',1000)},async say(transcript){
    const item_id=randomUUID()
    emit('input_audio_buffer.speech_started',{item_id})
    emit('conversation.item.input_audio_transcription.completed',{item_id,transcript})
    await tick()
  }}
}

test('挂断后才完成的手机规划只在独立任务连接执行一次，跨进程回执可以接着问',async()=>{
  const route=Promise.withResolvers(),screen=screens(()=>route.promise),f=file()
  const memory={voiceTurn:()=>'',saveVoice(){},answerRecall:(_,context)=>{
    assert.match(context,/公园东门/);return '公园东门'
  }}
  const core=companionCore(memory,screen,f),worker=socket()
  core.bind(worker)
  const a=call(memory,screen,core)
  await a.say('在地图帮我找个地方')
  a.hangup()
  route.resolve({app:'地图'})
  await tick()
  assert.equal(worker.sent.length,1)
  const {id}=JSON.parse(worker.sent[0].slice(7))
  assert.equal(core.plans.size,1)
  assert.equal(worker.readyState,1)
  core.close()
  screen.cancel()
  const next=companionCore(memory,screen,f),b=socket()
  next.bind(b)
  assert.match(next.context(),/未核实/)
  for(let i=0;i<2;i++)b.emit('message',JSON.stringify({id,message:'在公园东门。',verified:true}),false)
  assert.deepEqual(b.sent,['receipt:'+id,'receipt:'+id])
  assert.equal(next.plans.size,0)
  assert.equal(next.context().match(/公园东门/g).length,1)
  const c=call(memory,screen,next)
  await c.say('刚才找到了哪里')
  assert.deepEqual(c.spoken,['公园东门'])
  c.hangup()
  next.close()
})

test('正在回复时突然失去进程，下一通恢复用户的话，完整播完才消费',async()=>{
  const f=file(),screen=screens()
  let epoch=1,history=''
  const memory={memoryEpoch:()=>epoch,voiceTurn:()=>'',saveVoice(){},answerRecall:(_,h)=>{history=h;return '阿栗'}}
  const first=companionCore(memory,screen,f)
  const a=call(memory,screen,first)
  await a.say('楼下的橘猫叫阿栗')
  // Read the checkpoint before close handlers get a chance to run.
  const next=companionCore(memory,screen,f)
  assert.equal(fs.statSync(f).mode&0o777,0o600)
  a.hangup();first.close()
  const b=call(memory,screen,next)
  await b.say('它叫什么')
  assert.match(history,/阿栗/)
  assert.equal(b.spoken[0],'阿栗')
  b.phone.emit('message','played:1',false)
  b.hangup()
  assert.deepEqual(next.speech,[])
  next.remember([{key:'x',at:Date.now(),user:'不要带到下一通'}])
  epoch++
  assert.deepEqual(next.speech,[])
  assert.doesNotMatch(fs.readFileSync(f,'utf8'),/阿栗|下一通/)
  next.close()
})

test('挂断后工作继续，简报可跨重启，工作明细和确认码不落盘',async()=>{
  const f=file(),screen=screens(),listeners=new Set()
  let submitted=0,answer
  const memory={voiceSubmit(key,text,group,watch){submitted++;watch(33);return {id:33,started:true}},
    taskSnapshot:()=>[{id:33,active:true}],subscribeVoice(fn){listeners.add(fn);return ()=>listeners.delete(fn)},
    answerRecall:(_,h)=>{answer=h;return '先看超时'}}
  let core=companionCore(memory,screen,f)
  const a=call(memory,screen,core)
  await core.jobs.draft('task','查看消息')
  a.hangup()
  assert.equal(listeners.size,1)
  core.close()
  core=companionCore(memory,screen,f)
  for(const fn of listeners)fn(33,'完成','有两条建议。',true,()=>({task:'内部工作',detail:'私密明细',route:'ubuntu'}))
  assert.equal(a.spoken.length,0)
  assert.doesNotMatch(fs.readFileSync(f,'utf8'),/内部工作|私密明细/)
  core.close()
  core=companionCore(memory,screen,f)
  await core.jobs.reference('为什么')('query',new AbortController().signal)
  assert.match(answer,/两条建议/)
  assert.equal(submitted,1)
  core.close()
  assert.equal(listeners.size,0)
})

test('独立任务 WebSocket 真实回环，无通话、无模型连接也可重连和确认结果',async t=>{
  const req=createRequire(new URL('../src/channels/voice/call.mjs',import.meta.url))
  const ws=req(req.resolve('ws',{paths:[new URL('../src/channels/voice/',import.meta.url).pathname,path.join(os.homedir(),'.her','voice')]}))
  let connects=0
  const voice=serve({host:'127.0.0.1',peer:'127.0.0.1',port:0},{},ws,async()=>{connects++;throw Error()})
  t.after(()=>voice.close())
  await once(voice.server,'listening')
  const untracked=await fetch('http://127.0.0.1:'+voice.server.address().port+'/transfer-test',{
    method:'POST',headers:{'X-Companion-Client':'android'},body:JSON.stringify({id:randomUUID(),stage:0,image:'unused'})
  })
  assert.equal(untracked.status,200)
  assert.deepEqual(await untracked.json(),{})
  for(let n=0;n<4;n++){
    const client=new ws.WebSocket('ws://127.0.0.1:'+voice.server.address().port+'/actions',{headers:{'X-Companion-Client':'android'}})
    await once(client,'open')
    const id=randomUUID()
    client.send(JSON.stringify({id,message:'过期回执'}))
    assert.equal(String((await once(client,'message'))[0]),'receipt:'+id)
    client.close()
    await once(client,'close')
  }
  assert.equal(connects,0)
  assert.equal(voice.inflight(),null)
})

test('模拟六小时反复唤起、挂断、任务断连和迟到回执，无订阅泄漏、串话或命令重放',async()=>{
  let now=Date.now(),subscriptions=0
  const memory={subscribeVoice(){subscriptions++;return ()=>subscriptions--}}
  const screen=screens(),core=companionCore(memory,screen,null,()=>now)
  let worker=socket()
  core.bind(worker)
  for(let i=0;i<360;i++){
    const a=call(memory,screen,core),id=randomUUID()
    core.track(id,{app:'地图'})
    a.hangup()
    const old=worker
    worker=socket()
    core.bind(worker)
    old.emit('message',JSON.stringify({id,message:'过时结果'}),false)
    assert.equal(core.plans.size,1)
    const row=JSON.stringify({id,message:'这一轮完成。'})
    worker.emit('message',row,false)
    worker.emit('message',row,false)
    assert.equal(core.plans.size,0)
    assert.equal(subscriptions,1)
    assert.deepEqual(worker.sent,['receipt:'+id,'receipt:'+id])
    assert.doesNotMatch(core.context(),/过时结果/)
    assert.equal(a.spoken.length,0)
    now+=60000
  }
  now+=2*3600000
  assert.equal(core.context(),'')
  core.close()
  assert.equal(subscriptions,0)
})

test('子进程在写入后被强制终止，冷启动只恢复上下文和任务标识',()=>{
  const f=file(),id=randomUUID()
  const child=spawnSync(process.execPath,['--input-type=module','-e',`
    import {companionCore} from '${new URL('../src/core/mobile.mjs',import.meta.url)}'
    const core=companionCore({}, {},process.argv[1])
    core.remember([{key:'a',user:'小猫叫阿栗',at:Date.now()}])
    core.track(process.argv[2],{app:'地图',goal:'不要重复执行的命令'})
    process.kill(process.pid,'SIGKILL')
  `,f,id],{timeout:5000})
  assert.equal(child.signal,'SIGKILL',String(child.stderr))
  const core=companionCore({},screens(),f),worker=socket()
  core.bind(worker)
  assert.equal(core.speech[0].user,'小猫叫阿栗')
  assert.equal(core.plans.get(id).orphan,true)
  assert.deepEqual(worker.sent,[])
  assert.doesNotMatch(fs.readFileSync(f,'utf8'),/重复执行的命令/)
  core.close()
})

test('待处理的操作阻止空闲重启，完成或取消后释放',async()=>{
  const core=companionCore({},screens()),id=randomUUID()
  core.track(id,{app:'地图'})
  const pending=core.inflight()
  assert.ok(pending)
  core.event('screen-result:'+id+':找到公园')
  await pending
  assert.equal(core.inflight(),null)
  core.close()
})

test('挂断清除语音确认权限，即使同一耳机再次连接也不继承',async()=>{
  let approved=0
  const memory={voiceSubmit:async()=>({id:12,approve(){approved++;return true}})}
  const core=companionCore(memory,screens())
  const disconnect=core.attach(()=>{})
  core.jobs.route(true)
  const draft=await core.jobs.draft('k','检查项目')
  draft.played()
  const code=draft.literal.match(/[零一二三四五六七八九]，(?:[零一二三四五六七八九]，){1}[零一二三四五六七八九]/)[0]
  disconnect()
  core.attach(()=>{})
  core.jobs.route(true)
  core.jobs.consume('确认执行'+code)
  assert.equal(approved,0)
  core.close()
})

test('自检在手机任务连接执行，挂断后可收回执，下一通可问结果',async()=>{
  const memory={voiceTurn:()=>'',saveVoice(){},answerRecall:(_,ctx)=>ctx.includes('电量四成')?'四成':'未知'}
  const screen=screens(),core=companionCore(memory,screen),worker=socket()
  core.bind(worker)
  const a=call(memory,screen,core)
  a.phone.emit('message','self-check:v1',false)
  await a.say('开始手机自检。')
  assert.match(a.spoken[0],/四十五秒/)
  a.hangup()
  assert.equal(worker.sent.length,1)
  const command=JSON.parse(worker.sent[0].slice(7))
  assert.equal(command.selfCheck,true)
  worker.emit('message',JSON.stringify({id:command.id,message:'手机自检完成，电量四成。'}),false)
  const b=call(memory,screen,core)
  await b.say('刚才手机自检结果是什么')
  assert.deepEqual(b.spoken,['四成'])
  b.hangup()
  core.close()
})

test('真机监测仅在本地启用，通话中不注入断线，测试结果不混入用户话题',async t=>{
  const {observeStandby}=await import('../src/channels/voice/soak.mjs')
  const dir=file()
  fs.mkdirSync(dir)
  let idle=false,now=Date.now()
  assert.equal(observeStandby(dir,()=>true),undefined)
  fs.writeFileSync(path.join(dir,'soak-run.json'),JSON.stringify({start:now}))
  t.mock.timers.enable({apis:['setInterval','setTimeout']})
  const probe=observeStandby(dir,()=>idle,()=>now)
  const device=socket(),core=companionCore({},screens(),null,()=>now,probe)
  core.bind(device)
  now+=910000
  probe.poll()
  assert.equal(device.sent.length,0)
  idle=true
  probe.poll()
  const {id,selfCheck}=JSON.parse(device.sent[0].slice(7))
  assert.equal(selfCheck,true)
  idle=false
  t.mock.timers.tick(6000)
  assert.equal(device.readyState,1)
  device.emit('message',JSON.stringify({id,message:'手机自检完成，当时已锁屏，电量42%。'}),false)
  assert.equal(device.sent.at(-1),'receipt:'+id)
  assert.equal(core.context(),'')
  idle=true
  now+=21600000
  probe.poll()
  assert.equal(device.sent.length,2)
  core.close()
})

test('standby synthetic calls use the real relay without personal memory or audio',async()=>{
  const {diagnosticCall}=await import('../src/channels/voice/soak-call.mjs')
  const call=diagnosticCall(relay)
  assert.match(call.id,/^[0-9a-f-]{36}$/)
  call.hangup()
  try{assert.equal(await call.verify('手机自检完成，当时已锁屏，电量38%。'),true)}
  finally{call.close()}
})

test('local file transfer check can only send one fixed message to self',async()=>{
  const {transferCheck}=await import('../src/tools/mobile/parallel-check.mjs')
  const dir=file()
  fs.mkdirSync(dir)
  const core=companionCore({},screens()),worker=socket()
  core.bind(worker)
  fs.writeFileSync(path.join(dir,'transfer-check.json'),JSON.stringify({at:Date.now(),to:'其他人',body:'自定义'}))
  transferCheck(dir,core)
  transferCheck(dir,core)
  assert.equal(worker.sent.length,1)
  const {wechat}=JSON.parse(worker.sent[0].slice(7))
  assert.equal(wechat.to,'文件传输助手')
  assert.match(wechat.body,/^Companion 后台测试 \d\d:\d\d:\d\d$/)
  core.close()
})

test('visual transfer only on exact target and test body in one confirmation',async()=>{
  const {transferPoint}=await import('../src/tools/mobile/parallel-check.mjs')
  const rows=['发送给','文件传输助手','body','取消','发送'].map((label,i)=>({label,y:Math.min(i,3)*100,x:i*100,confidence:1}))
  assert.equal(transferPoint(rows,3).op,'send')
  for(const item of rows.filter(x=>x.label!=='取消'))assert.equal(transferPoint(rows.filter(x=>x!==item),3).op,'wait')
  assert.equal(transferPoint([...rows,rows[1]],3).op,'wait')
  assert.equal(transferPoint(rows,4).op,'wait')
})

test('订单预览与主屏移交须同时核实才记录成功经验',()=>{
  for(const events of [['verified'],['moved'],['verified','moved'],['moved','verified']]){
    const id=randomUUID(),learned=[],states=[]
    const core=companionCore({agent:{dispatched(){},settle:(_tool,_id,state)=>states.push(state)}},
      {verified:key=>learned.push(key),cancel(){}},file())
    core.track(id,{app:'美团',reviewTransfer:true,semantic:{permission:{showResult:true}}})
    for(const event of events)core.event('screen-'+event+':'+id)
    assert.deepEqual(learned,[])
    core.event('screen-result:'+id+':操作结束')
    const success=events.length===2
    assert.deepEqual(learned,success?[id]:[])
    assert.equal(states.at(-1),success?'completed':'unverified')
    assert.equal(core.snapshot().recent.at(-1)?.page,success?'结算页':undefined)
    core.close()
  }
})

test('微信分享成功后遇锁屏，只能补查一次，取消后不继续',async t=>{
  const {mobileOpration}=await import('../src/tools/mobile/index.mjs')
  for(const cancel of [false,true]){
    const screen={cancel(){}},core=companionCore({},screen),device=socket()
    t.after(()=>core.close())
    core.bind(device)
    const mobile=mobileOpration(core,screen)
    const cmds=()=>device.sent.filter(s=>s.startsWith('screen:{')).map(s=>JSON.parse(s.slice(7)))
    const emit=packet=>device.emit('message',JSON.stringify(packet))
    emit({pages:[],locked:false})
    mobile.wechat({send:{to:'收件人',body:'测试'},background:true})
    const sent=cmds()[0]
    emit({id:sent.id,message:'已分享',wechat:{version:1,operation:'messages.send',display:'secondary',evidence:'share',attempted:true}})
    await tick()
    const read=cmds()[1]
    assert.equal(read.viewChat.verifyOnly,true)
    const fail=id=>emit({id,message:'锁屏',wechat:{version:1,operation:'chat.open',display:'secondary',evidence:'none',attempted:false}})
    fail(read.id)
    await tick()
    assert.equal(cmds().length,2)
    emit({pages:[],locked:true})
    await tick()
    assert.equal(cmds().length,2)
    if(cancel)mobile.cancel('')
    emit({pages:[],locked:false})
    await tick()
    emit({pages:[],locked:false})
    await tick()
    if(!cancel){
      assert.deepEqual(cmds()[2].viewChat,read.viewChat)
      fail(cmds()[2].id)
      await tick()
      emit({pages:[],locked:false})
      await tick()
    }
    assert.equal(cmds().length,cancel?2:3)
    assert.equal(cmds().filter(c=>c.wechat).length,1)
  }
})

test('固定自检经过真机任务接口，模拟挂断后核实回执，只触发一次',async()=>{
  const {hangupCheck}=await import('../src/channels/voice/soak.mjs')
  const dir=file(),events=[]
  fs.mkdirSync(dir)
  const core=companionCore({},screens()),worker=socket()
  core.bind(worker)
  fs.writeFileSync(path.join(dir,'hangup-check.json'),JSON.stringify({at:Date.now()}))
  try{
    for(let n=0;n<2;n++)hangupCheck(dir,core,relay,k=>events.push(k))
    assert.deepEqual(events,['hangupProbe'])
    assert.equal(worker.sent.length,1)
    const {id,selfCheck}=JSON.parse(worker.sent[0].slice(7))
    assert.equal(selfCheck,true)
    worker.emit('message',JSON.stringify({id,message:'手机自检完成，当时已锁屏，电量80%。'}),false)
    await new Promise(resolve=>setTimeout(resolve,30))
    assert.deepEqual(events,['hangupProbe','hangupVerified'])
    assert.equal(core.recent(),undefined)
  }finally{core.close()}
})
test('微信聊天自检复用正常发送与回查流程，限制到固定联系人和测试内容',async()=>{
  const {transferCheck}=await import('../src/tools/mobile/parallel-check.mjs')
  const dir=file(),commands=[]
  fs.mkdirSync(dir)
  const at=Date.now()
  fs.writeFileSync(path.join(dir,'transfer-check.json'),JSON.stringify({at,chat:true,to:'别人',body:'任意内容'}))
  for(let i=0;i<2;i++)transferCheck(dir,{online:true,inflight:()=>false},at,{wechat:x=>commands.push(x)})
  assert.equal(commands.length,1)
  assert.equal(commands[0].send.to,'文件传输助手')
  assert.match(commands[0].send.body,/^Companion 对话测试 \d\d:\d\d:\d\d$/)
  assert.ok(commands[0].background)
})
