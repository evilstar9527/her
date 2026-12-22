import '../scripts/test-env.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { STATE_DIR, config } from '../src/infrastructure/config.mjs'
import { ChatDaemon } from '../src/core/daemon.mjs'
import { stdoutIO } from '../src/channels/feishu/io.mjs'
import { receive } from '../src/channels/feishu/personal.mjs'
import { workBridge } from '../src/tools/work/bridge.mjs'

function fixture(transport,agent,judge) {
  const dir=fs.mkdtempSync(path.join(STATE_DIR,'work-')), out=[], notices=[], calls=[], chat=[]
  const io=stdoutIO(s=>out.push(JSON.parse(s)))
  let now=Date.now()
  const opts={io,stateFile:path.join(dir,'state.json'),cfg:{...config.chat,cwd:dir},now:()=>now,contextFn:()=>'',mcpConfig:false,catchUp:false,
    runFn:o=>{calls.push(o);return {promise:Promise.resolve({sawInit:true,sessionId:'test',elapsedMs:10,result:{text:'公司机密结果',isError:false}})}}}
  const personal={text:(id,text)=>notices.push(text),listen:()=> '工作任务，发消息给同事检查公司机密项目'}
  const memory={seen:()=>false,chat:(id,text)=>{chat.push(text);return '好'}}
  let d,bridge
  function start(){
    d=new ChatDaemon(opts)
    bridge=workBridge(d,personal.text,true,undefined,transport,undefined,agent,judge)
    d.caps.push(bridge)
    bridge.onStart()
    return d
  }
  const send=(id,content,extra={})=>receive({sender_id:'owner',sender_type:'user',message_id:id,chat_type:'p2p',message_type:'text',content,...extra},'owner',memory,personal,bridge)
  return {d:start(),get bridge(){return bridge},start,send,io,out,notices,calls,chat,advance:ms=>{now+=ms}}
}
test('本人显式派单走完整工作队列，个人版不进记忆、不带详情，跨重启去重',async()=>{
  const f=fixture()
  await f.send('a','工作：检查公司机密项目')
  await f.d.idle()
  assert.equal(f.calls.length,1)
  assert.equal(f.calls[0].prompt,'检查公司机密项目')
  assert.equal(f.chat.length,0)
  assert.ok(JSON.stringify(f.out).includes('公司机密结果'))
  assert.ok(f.notices.join('').includes('工作飞书'))
  assert.ok(!f.notices.join('').includes('机密'))
  const d=f.start()
  await f.send('a','工作：检查公司机密项目')
  await f.send('s','工作进度')
  await d.idle()
  assert.equal(f.calls.length,1)
  assert.match(f.notices.at(-1),/已回复/)
})
test('对外发送语音任务先预览，明确文字确认一次，过期不执行',async()=>{
  const f=fixture()
  const voice=id=>f.send(id,'file_key',{message_type:'audio'})
  await voice('a')
  assert.ok(JSON.stringify(f.out).includes('检查公司机密项目'))
  assert.ok(!f.notices.join('').includes('机密'))
  assert.equal(f.calls.length,0)
  await f.send('b','确认工作 #1')
  await f.d.idle()
  await f.send('c','确认工作 #1')
  await voice('d')
  f.advance(11*60000)
  await f.send('e','确认工作 #2')
  assert.equal(f.calls.length,1)
  assert.match(f.notices.at(-1),/过期/)
})
test('非本人、普通对话、引用转发、密钥不执行，飞书副本异常不阻止本人派单',async()=>{
  const f=fixture()
  await f.send('a','工作：查日志',{sender_id:'other'})
  await f.send('b','工作：查日志',{chat_type:'group'})
  await f.send('c','工作：查日志',{message_type:'merge_forward'})
  await f.send('d','今天工作有点累')
  await f.send('e','工作：密码 password='+globalThis.crypto.randomUUID())
  assert.equal(f.calls.length,0)
  f.io.send=async()=>{throw Error('公司机密故障')}
  await f.send('f','/work 修复公司机密项目')
  await f.d.idle()
  assert.deepEqual(f.chat,['今天工作有点累'])
  assert.equal(f.calls.length,1)
  const [row]=f.bridge.observe()
  assert.equal(row.state,'replied')
  assert.equal(row.progress.delivery,false)
  assert.equal(row.mirror,'failed')
  assert.ok(!f.notices.join('').includes('机密'))
  assert.match(f.notices.at(-1),/投递失败/)
})

test('只停止指定的个人派单，取消的排队任务不会恢复执行',async()=>{
  const f=fixture()
  f.d.paused=true
  await f.send('a','工作：甲')
  await f.send('b','工作：乙')
  await f.send('c','停止工作 #1')
  assert.equal(f.d.queue.length,1)
  const d=f.start()
  d.pump()
  await d.idle()
  assert.deepEqual(f.calls.map(c=>c.prompt),['乙'])
  await f.send('status','工作进度 #1')
  assert.match(f.notices.at(-1),/已取消/)
})
test('结果卡片和备用私信均失败时，个人版如实报告投递失败',async()=>{
  const f=fixture()
  f.d.paused=true
  await f.send('a','工作：甲')
  const fail=async()=>{throw Error('工作故障详情')}
  f.io.patchCard=f.io.reply=f.io.send=fail
  f.d.paused=false
  f.d.pump()
  await f.d.idle()
  assert.match(f.notices.at(-1),/投递失败/)
  assert.ok(!f.notices.join('').includes('故障详情'))
})
test('到达过晚的指令不补跑，工作内容不会借由音频确认误执行',async()=>{
  const f=fixture()
  await f.send('old','工作：甲',{create_time:String(Date.now()-3600000)})
  await f.send('a','file',{message_type:'audio'})
  await receive({sender_type:'user',sender_id:'owner',chat_type:'p2p',message_id:'b',message_type:'audio'},'owner',
    {seen:()=>false},{listen:()=> '确认工作 #1',text:(_,s)=>f.notices.push(s)},f.d.caps.at(-1))
  assert.match(f.notices.at(-1),/文字/)
  assert.equal(f.calls.length,0)
})
test('收件人不匹配时，派单不会转回私人聊天',async()=>{
  const f=fixture()
  const work=workBridge(f.d,(_,s)=>f.notices.push(s),false)
  await receive({sender_type:'user',sender_id:'owner',chat_type:'p2p',message_id:'a',message_type:'text',content:'工作：检查发布'},
    'owner',{seen:()=>false,chat:assert.fail},{},work)
  assert.match(f.notices[0],/未匹配/)
  assert.equal(f.out.length,0)
})

test('实时通话交代代发任务，仅给出进度，文字确认后才进入工作队列',async()=>{
  const f=fixture()
  const draft=await f.bridge.voiceSubmit('live-1','发消息给同事核对机密报告')
  assert.equal(draft.id,1)
  assert.match(f.notices.join(''),/在这里打字/)
  assert.match(f.bridge.voiceProgress(),/等待文字确认/)
  assert.doesNotMatch(f.bridge.voiceProgress()+f.notices.join(''),/机密/)
  assert.equal(f.calls.length,0)
  await f.send('confirm','确认工作 #1')
  await f.d.idle()
  assert.equal(f.calls.length,1)
  assert.equal(f.calls[0].prompt,'发消息给同事核对机密报告')
  assert.match(f.bridge.voiceProgress(),/已回复/)
})

test('call approval enqueues exactly once, reports delivery status only, expires with draft',async()=>{
  const f=fixture(), reports=[]
  const off=f.bridge.subscribeVoice((...args)=>reports.push(args))
  const draft=await f.bridge.voiceSubmit('a','发消息给同事核对机密报告')
  assert.equal(f.calls.length,0)
  assert.equal(draft.approve(),true)
  assert.equal(draft.approve(),false)
  await f.send('b','确认工作 #1')
  await f.d.idle()
  assert.equal(f.calls.length,1)
  assert.equal(f.calls[0].prompt,'发消息给同事核对机密报告')
  assert.equal(reports.length,1)
  assert.match(reports[0][1],/已回复/)
  assert.doesNotMatch(JSON.stringify(reports),/机密/)
  off()
  const old=await f.bridge.voiceSubmit('c','通知同事另一个任务')
  f.advance(600001)
  assert.equal(old.approve(),false)
})

test('非外发工作语音直接执行，重放不重复派单，带外发要求的复合任务仍需确认',async()=>{
  const f=fixture()
  const seen=[]
  const first=await f.bridge.voiceSubmit('call-a','检查今天的日志',null,id=>seen.push(id))
  assert.deepEqual(first,{id:1,started:true})
  await f.d.idle()
  await f.bridge.voiceSubmit('call-a','检查今天的日志')
  assert.deepEqual(seen,[1])
  assert.match(f.calls[0].system,/结论：/)
  const draft=await f.bridge.voiceSubmit('call-b','分析日志再转发给同事')
  assert.ok(draft.approve)
  assert.equal(f.calls.length,1)
  assert.doesNotMatch(f.notices.join(''),/今天的日志|转发给同事/)
})

test('口播只取明确的简短结论，不念日志、验证码或整段正文',async()=>{
  const {conclusion,outbound}=await import('../src/tools/work/policy.mjs')
  assert.equal(conclusion('**结论：**服务已恢复。\n详情见日志'),'服务已恢复。')
  for (const s of ['工作详情','结论：验证码 123456','结论：https://example.test','结论：'+ '长'.repeat(101)]) assert.equal(conclusion(s),undefined)
  for (const s of ['把日报发给我同事','给小王发个消息','把结果发到群里','通知小李','send a message','回复这封邮件']) assert.ok(outbound(s))
  assert.equal(outbound('检查日志，完成后告诉我，详情发到工作飞书'),false)
  const {guardDecision}=await import('../src/tools/work/guard.mjs')
  const guard=command=>guardDecision({tool_name:'Bash',tool_input:{command}})
  assert.ok(guard('lark-cli --profile studio im +messages-send --text hello'))
  assert.equal(guard('lark-cli im +chat-messages-list'),null)
})

test('一个工作会话有多个项目标签，单独查找、重启和恢复仍是同一任务',async()=>{
  const f=fixture()
  const submission=await f.bridge.voiceSubmit('tagged','核对登录协议',null,undefined,false,undefined,['demo_backend','demo-ios'])
  assert.ok(submission.started)
  await f.d.idle()
  const [first]=f.bridge.observe({project:'demo-backend'})
  assert.deepEqual(first.project,['demo-backend','demo-ios'])
  assert.equal(first.id,f.bridge.observe({project:['demo-ios']})[0].id)
  assert.deepEqual(f.bridge.observe({project:'studio-server'}),[])
  assert.equal(f.calls.length,1)
  const d=f.start()
  const action=f.bridge.control({kind:'resume',id:first.runId,text:'再核对一次'},'another')
  assert.equal(action.approve(),true)
  await d.idle()
  const rows=f.bridge.observe({target:first.id})
  assert.equal(rows.length,2)
  assert.equal(rows[0].id,rows[1].id)
  assert.notEqual(rows[0].runId,rows[1].runId)
  assert.deepEqual(rows[0].project,first.project)
})

test('飞书草稿在确认前不发，确认绑定同一个目标，只消费一次，失败不重放',async()=>{
  const sent=[]
  const f=fixture({resolve:async r=>({space:'alpha',to:r.to,body:r.body}),send:async draft=>{
    sent.push(draft)
    if(sent.length===2)throw Error('timeout')
    return 'om_receipt'
  }})
  const r={workSpace:['alpha'],to:'测试群',body:'测试正文'}
  const item=await f.bridge.feishuDraft('key',r)
  assert.match(item.receipt.literal,/尚未发送/)
  assert.equal(sent.length,0)
  await f.send('confirmation','确认工作 #1')
  assert.equal(item.approve(),false)
  assert.equal(sent.length,1)
  assert.equal(f.bridge.observe({target:'work:1'})[0].state,'delivered')
  const next=await f.bridge.feishuDraft('next',r)
  assert.ok(next.approve())
  await Promise.all(f.bridge.inflight())
  assert.equal(f.bridge.observe({target:'work:2'})[0].state,'unverified')
  assert.equal(next.approve(),false)
  const stale=await f.bridge.feishuDraft('old',r)
  f.advance(610000)
  assert.equal(stale.approve(),false)
  assert.equal(sent.length,2)
  assert.equal(f.calls.length,0)
})
test('飞书副本延迟时任务已登记并独立执行，回执仍归属同一话题',async()=>{
  const f=fixture()
  let release
  f.io.send=()=>new Promise(r=>{release=r})
  const job=await f.bridge.voiceSubmit('async','核对日志')
  assert.ok(job.started)
  try{
    for(let i=0;i<100&&!f.calls.length;i++)await new Promise(r=>setTimeout(r,10))
    assert.equal(f.calls.length,1)
    assert.equal(f.bridge.observe({includeTitle:true})[0].title,'核对日志')
    assert.equal(f.bridge.observe()[0].title,undefined)
  }finally{release(['om_mirror'])}
  await f.d.idle()
  assert.ok(f.d.thread('companion-work-1').cards.includes('om_mirror'))
  assert.equal(f.bridge.observe()[0].state,'replied')
})
test('配对手机按会话查看各次委派及结果，重启后保留，普通观察不泄露正文',async()=>{
  const f=fixture()
  await f.send('a','工作：核对第一版')
  await f.d.idle()
  const next=f.bridge.control({kind:'resume',id:1,text:'再核对第二版'},'again')
  assert.ok(next.approve())
  await f.d.idle()
  f.start()
  const rows=f.bridge.detail('work:1')
  assert.equal(rows.length,2)
  assert.match(rows[0].goal,/第二版/)
  assert.equal(rows[1].goal,'核对第一版')
  assert.equal(rows[1].result,'公司机密结果')
  assert.ok(rows.every(x=>x.state==='replied'&&x.endedAt))
  assert.doesNotMatch(JSON.stringify(f.bridge.observe()),/公司机密结果|第一版/)
  assert.deepEqual(f.bridge.detail('work:3'),[])
})

test('任务页暂停排队任务，重启后追加并恢复原任务，最初原话不变',async()=>{
  const f=fixture()
  f.d.paused=true
  await f.bridge.voiceSubmit('v','查延迟',null,null,false,null,['personal'],'你看看刚刚那次为什么这么慢')
  const data=()=>({task:{id:'work:1'},runs:f.bridge.detail('work:1'),...f.bridge.options('work:1')})
  const initial=data()
  assert.equal(initial.runs[0].original,'你看看刚刚那次为什么这么慢')
  assert.match(f.bridge.change(initial,'pause','暂停','a'),/暂停/)
  assert.equal(f.d.queue.length,0)
  assert.match(f.bridge.change(initial,'pause','暂停','a'),/变化/)
  const d=f.start()
  assert.equal(data().runs[0].state,'paused')
  assert.match(f.bridge.change(data(),'redirect','先看网络','b'),/保存/)
  assert.equal(d.queue.length,0)
  assert.match(f.bridge.change(data(),'resume','继续','c'),/恢复/)
  await d.idle()
  assert.equal(f.calls.length,1)
  assert.match(f.calls[0].prompt,/先看网络/)
  assert.equal(data().runs[0].original,'你看看刚刚那次为什么这么慢')
  assert.equal(data().runs[0].state,'replied')
  assert.match(f.bridge.change(data(),'add','也看看服务器','d'),/执行/)
  await d.idle()
  assert.equal(f.calls.length,2)
  assert.equal(data().runs.length,2)
})
test('只调整当前运行，执行器停止后显示暂停，恢复使用同一话题',async()=>{
  const f=fixture()
  let finish,started
  const ready=new Promise(r=>started=r)
  const changes=[]
  f.d.runFn=()=>({promise:new Promise(resolve=>{finish=resolve;started()}),
    steer:(text,redirect)=>{changes.push({text,redirect});return true},
    stop:reason=>finish({stopReason:reason,sawInit:true,sessionId:'test',elapsedMs:1})})
  await f.send('a','工作：检查延迟')
  await ready
  const data=()=>({task:{id:'work:1'},runs:f.bridge.detail('work:1'),...f.bridge.options('work:1')})
  f.bridge.change(data(),'add','加上昨天','1')
  f.bridge.change(data(),'redirect','先看现在','2')
  assert.deepEqual(changes.map(x=>x.redirect),[false,true])
  f.bridge.change(data(),'pause','暂停','3')
  await f.d.idle()
  assert.equal(data().runs[0].state,'paused')
  assert.ok(data().actions.includes('resume'))
})
test('暂停排队时直发同时恢复，保留旧补充并只加入一次新消息',async()=>{
  const f=fixture()
  f.d.paused=true
  await f.bridge.voiceSubmit('v','查延迟',null,null,false,null,['personal'],'看看延迟')
  const data=()=>({task:{id:'work:1'},runs:f.bridge.detail('work:1'),...f.bridge.options('work:1')})
  f.bridge.change(data(),'pause','暂停','a')
  f.bridge.change(data(),'add','先看网络','b')
  assert.match(f.bridge.change({...data(),direct:true},'add','仅看昨天','c'),/恢复/)
  assert.equal(f.d.queue.length,1)
  assert.match(f.d.queue[0].text,/先看网络\n仅看昨天$/)
  assert.equal(f.d.queue[0].text.split('仅看昨天').length,2)
})

test('验收暂不可用时重启只补验，不重跑工作或重复提交，使用最新目标',async()=>{
  const states=[],reviews=[]
  const f=fixture(undefined,{settle:(_kind,id,status)=>states.push(status)},async input=>{
    reviews.push(input)
    return reviews.length===1?'unverified':'completed'
  })
  let runs=0
  f.d.runFn=()=>{runs++;return {promise:Promise.resolve({exitCode:0,sawInit:true,sessionId:'test',result:{text:'结论：已核对完毕'}})}}
  await f.bridge.voiceSubmit('recheck','查延迟',null,null,false,null,['personal'],'查看延迟')
  await f.d.idle()
  await Promise.all(f.bridge.inflight())
  assert.equal(reviews.length,1)
  assert.equal(states.at(-1),'unverified')
  f.advance(31000)
  f.start()
  await Promise.all(f.bridge.inflight())
  assert.equal(reviews.length,2)
  assert.equal(reviews[1].goal,reviews[0].goal)
  assert.equal(reviews[1].brief,'已核对完毕')
  assert.equal(states.at(-1),'completed')
  f.start()
  assert.equal(reviews.length,2)
  assert.equal(runs,1)
  assert.equal(f.calls.length,0)
})
test('长期计划使用既有工作队列，不主动推送，不重放或发送对外消息',async()=>{
  const f=fixture()
  const r={goal:'检查测试覆盖率',operation:'start',workSpace:['personal']}
  assert.equal((await f.bridge.planSubmit('horizon',r)).pending,true)
  await f.d.idle()
  await f.bridge.planSubmit('horizon',r)
  await f.bridge.planSubmit('other',{...r,goal:'给同事发送测试消息'})
  await f.d.idle()
  assert.equal(f.calls.length,1)
  assert.equal(f.notices.length,0)
  assert.equal(f.out.length,0)
})

test('paired session chooses exact engine and device, persists across restart, never posts a work card',async()=>{
  for(const target of [{device:'mac',area:'alpha',engine:'codex'},{device:'mac-mini',area:'alpha',engine:'claude'},{device:'mac',area:'personal',engine:'claude'}]){
    const f=fixture()
    const run=opts=>{
      f.calls.push(opts)
      return {promise:Promise.resolve({sawInit:true,sessionId:'test',codexThreadId:'test',exitCode:0,elapsedMs:10,result:{text:'OK',isError:false}})}
    }
    Object.assign(f.d,{attachRemote:()=>{},routeFn:()=>{throw Error('unexpected routing')},fallbackFn:run})
    const body={key:'app-new-0000000001',text:'查看工程结构',target}
    assert.equal((await f.bridge.startSession({...body,lookup:true})).code,404)
    assert.equal((await f.bridge.startSession({...body,offline:true})).code,503)
    assert.equal((await f.bridge.startSession({...body,text:'发消息给同事检查公司机密项目'})).code,422)
    assert.deepEqual(await f.bridge.startSession(body),{id:'work:1'})
    await f.d.idle()
    assert.equal(f.calls.length,1)
    assert.equal(f.calls[0].device,target.device)
    assert.equal(f.calls[0].area,target.area)
    assert.equal(f.d.thread('companion-work-1').route,target.engine==='codex'?'codex':'ubuntu')
    assert.equal(f.out.length,0)
    const daemon=f.start()
    Object.assign(daemon,{attachRemote:()=>{},fallbackFn:run,routeFn:()=>{throw Error('unexpected routing')}})
    assert.deepEqual(daemon.thread('companion-work-1').sessionTarget,target)
    assert.deepEqual(await f.bridge.startSession({...body,offline:true}),{id:'work:1'})
    assert.equal(f.calls.length,1)
    const resume=f.bridge.control({kind:'resume',id:1,fromDetail:true,text:'再检查一次'},'next')
    assert.ok(resume.approve())
    await daemon.idle()
    assert.equal(f.calls.length,2)
    assert.equal(f.calls[1].device,target.device)
    assert.equal(f.calls[1].area,target.area)
    assert.equal(daemon.thread('companion-work-1').route,target.engine==='codex'?'codex':'ubuntu')
    assert.equal(f.out.length,0)
  }
})

test('直接工作话题完成后也验收，重复恢复不会重跑',async()=>{
  const results=[],reviews=[]
  const f=fixture(undefined,{settle:(_,id,status)=>results.push(status)},async req=>{
    reviews.push(req)
    return {match:'exact',status:'completed'}
  })
  const job={threadKey:'direct-test',messageId:'direct',text:'检查构建'}
  f.bridge.track(job)
  const cur={job,startedAt:Date.now()}
  f.bridge.onBeforeRun(cur)
  f.bridge.onRunEnd(cur,{exitCode:0,result:{text:'结论：构建通过'}})
  await Promise.all(f.bridge.inflight())
  f.start()
  assert.equal(reviews.length,1)
  assert.equal(reviews[0].brief,'构建通过')
  assert.equal(results.at(-1),'completed')
  assert.equal(f.calls.length,0)
})

test('手机 Claude 新会话在原进程就绪后可追加，旧轮次、重复提交和未确认回执不误报',async()=>{
  const f=fixture(),calls=[]
  const ready=Promise.withResolvers(),done=Promise.withResolvers()
  let turn
  Object.assign(f.d,{attachRemote:()=>{},runFn:opts=>{
    assert.equal(opts.phoneClaude,true)
    ready.resolve()
    return {get inputTurn(){return turn},promise:done.promise,
      input:r=>{calls.push(r);return calls.length===1?{ok:true}:{unknown:true}},
      stop:reason=>done.resolve({stopReason:reason,sawInit:true,sessionId:'test',elapsedMs:1})}
  }})
  await f.bridge.startSession({key:'app-live-0000000001',text:'检查延迟',target:{device:'mac',area:'personal',engine:'claude'}})
  await ready.promise
  const data=()=>({task:{id:'work:1'},runs:f.bridge.detail('work:1'),...f.bridge.options('work:1')})
  assert.deepEqual(data().actions,['pause'])
  turn='a'
  const first=data()
  assert.ok(first.actions.includes('add'))
  assert.match(await f.bridge.change(first,'add','补充昨天的数据','one'),/已接收/)
  assert.match(await f.bridge.change(data(),'add','补充昨天的数据','one'),/未修改/)
  const old=data()
  turn='b'
  assert.match(await f.bridge.change(old,'redirect','看看今天','two'),/未修改/)
  assert.match(await f.bridge.change(data(),'redirect','看看今天','two'),/未核实/)
  assert.deepEqual(calls.map(x=>[x.turn,x.op]),[['a','add'],['b','redirect']])
  f.bridge.change(data(),'pause','停止','three')
  await f.d.idle()
})

test('简短执行结果不依赖固定标题，验收服务恢复后仅重验',async()=>{
  let runs=0,checks=0
  const states=[]
  const f=fixture(undefined,{settle:(_kind,id,status)=>states.push(status)},async input=>{
    assert.equal(input.brief,'已核对延迟正常')
    return ++checks===3?'completed':'unverified'
  })
  f.d.runFn=()=>{runs++;return {promise:Promise.resolve({exitCode:0,sawInit:true,sessionId:'test',result:{text:'已核对延迟正常'}})}}
  await f.bridge.voiceSubmit('recheck153','查延迟',null,null,false,null,['personal'],'查看延迟')
  await f.d.idle()
  await Promise.all(f.bridge.inflight())
  for(const elapsed of [31000,121000]){f.advance(elapsed);f.start();await Promise.all(f.bridge.inflight())}
  assert.equal(checks,3)
  assert.equal(states.at(-1),'completed')
  assert.equal(runs,1)
  assert.equal(f.calls.length,0)
})
