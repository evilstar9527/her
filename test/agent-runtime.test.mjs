import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync,writeFileSync} from 'node:fs'
import {EventEmitter} from 'node:events'
import {randomUUID} from 'node:crypto'
import {agentRuntime,reliability} from '../src/tasks/runtime.mjs'
import {taskHub} from '../src/tasks/hub.mjs'
import {listTasks} from '../src/tasks/list.mjs'
import {voiceMind} from '../src/mind/dialogue.mjs'
import {reviewWork} from '../src/mind/evaluator.mjs'
import {companionCore} from '../src/core/mobile.mjs'
import {mobileOpration} from '../src/tools/mobile/index.mjs'
import {feishuTransport} from '../src/tasks/feishu.mjs'
const dir=()=>process.env.HER_HOME+'/'+randomUUID()
const base={goal:'不应保存的目标',context:'私有上下文'}
const query={...base,tool:'folo',operation:'unread.count'}
const work={...base,tool:'work',operation:'start',workSpace:['personal']}
const entry={entries:{id:'123',title:'测试标题',content:'测试内容'}}
const call=(name,args)=>({tool_calls:[{id:randomUUID(),type:'function',function:{name,arguments:JSON.stringify(args)}}]})
test('规划、验收与经验按用户目标统计，不将两次查询算作两次完成',async()=>{
  const root=dir(),file=root+'/private/runtime.json'
  const agent=agentRuntime({file})
  const run=taskHub({memory:{agent},clients:{folo:async args=>args[0]==='timeline'?{entries:[entry]}:entry}}).turn({key:'one'})
  let i=0
  const think=voiceMind({models:['deepseek-flash'],key:async()=>'test',request:async(_,o)=>{
    const {messages}=JSON.parse(o.body)
    const prev=i?JSON.parse(messages.at(-1).content):null
    const message=i===0?call('folo',{...base,operation:'timeline.list',milestones:['timeline.list','entries.get']}):
      i===1?call('folo',{...base,operation:'entries.get',target:prev.data.items[0].ref}):
      call('reply',{answer:'读过了',assessment:'completed'})
    if(i)assert.deepEqual(prev.meta.runtime.remaining,i===1?['entries.get']:[])
    i++
    return Response.json({choices:[{message}]})
  }})
  await think({utterance:'看第一篇'},{query:run,runtime:run.runtime})
  assert.equal(i,3)
  const {stats}=await listTasks(['--stats'],root)
  assert.equal(stats.completed,1)
  assert.equal(stats.total,1)
  assert.equal(agentRuntime({file}).experience().length,2)
  assert.doesNotMatch(readFileSync(file,'utf8'),/私有|保存的目标|测试标题|测试内容/)
  const less=taskHub({memory:{agent},clients:{folo:async()=>({entries:[entry]})}}).turn({key:'two'})
  less.runtime.plan(['timeline.list','entries.get'])
  await less({...query,operation:'timeline.list'})
  less.runtime.review('completed')
  assert.equal(agent.snapshot().at(-1).status,'partial')
})
test('暂时性只读错误恢复，权限拒绝不重试，取消后不能再查',async()=>{
  const agent=agentRuntime()
  let n=0
  const run=taskHub({memory:{agent},clients:{folo:async()=>{if(!n++)throw Error();return {count:0}}}}).turn({key:'1'})
  assert.equal((await run(query)).data.count,0)
  assert.equal(reliability(agent.snapshot()).recovered,1)
  const denied=taskHub({memory:{agent},clients:{folo:async()=>{n++;throw Error('scope')}}}).turn({key:'2'})
  assert.equal((await denied(query)).error.code,'scope')
  assert.equal(n,3)
  const controller=new AbortController()
  const stop=taskHub({memory:{agent},clients:{folo:async()=>{n++;controller.abort();throw Error()}}}).turn({key:'3',signal:controller.signal})
  await assert.rejects(stop(query))
  assert.equal(n,4)
  assert.equal(agent.snapshot().at(-1).status,'cancelled')
})
test('同一派单并发和重启去重，工作结果必须匹配该次运行，重复回执不重复计数',async()=>{
  const file=dir(),pending=Promise.withResolvers()
  let count=0
  function open(){
    const agent=agentRuntime({file})
    const core={watch:p=>p,jobs:{draft(){count++;return pending.promise}}}
    const hub=taskHub({memory:{agent,voiceSubmit(){}},core})
    return {agent,run:hub.turn({key:'dispatch',utterance:'整理工作'})}
  }
  const one=open(),first=one.run(work)
  assert.equal(one.run(work).status,'blocked')
  pending.resolve({id:'work:7',runId:8})
  await first
  const {agent,run}=open()
  assert.equal(run(work).status,'blocked')
  assert.equal(count,1)
  agent.settle('work',7,'completed')
  assert.equal(agent.snapshot()[0].status,'pending')
  agent.settle('work',8,'completed')
  agent.settle('work',8,'failed')
  const stats=reliability(agent.snapshot())
  assert.equal(stats.blockedDuplicates,2)
  assert.equal(stats.completed,1)
})
test('写入丢失回执及检查点损坏都不重放',async()=>{
  const file=dir(),agent=agentRuntime({file})
  let writes=0
  const run=taskHub({memory:{agent},clients:{folo:async args=>{
    if(args[0]==='timeline')return {entries:[entry]}
    writes++;throw Error('丢失回执')
  }}}).turn({key:'mark',utterance:'标为已读'})
  const target=(await run({...query,operation:'timeline.list'})).data.items[0].ref
  const mark={...query,operation:'entries.markRead',target,authorization:'标为已读'}
  assert.equal((await run(mark)).status,'unverified')
  assert.equal(run(mark).status,'blocked')
  writeFileSync(file,'{')
  assert.equal(agentRuntime({file}).session('x').run(work,{},assert.fail).status,'blocked')
  assert.equal(writes,1)
})
test('微信分享与聊天接管同一目标，挂断重启后仍以最终验收为准',()=>{
  const file=dir(),state=dir()
  const agent=agentRuntime({file})
  const core=companionCore({agent},{cancel(){}},state)
  const commands=[]
  core.bind(Object.assign(new EventEmitter(),{readyState:1,send:s=>commands.push(JSON.parse(s.slice(7)))}))
  const mobile=mobileOpration(core,{})
  const run=taskHub({memory:{agent},core,mobile}).turn({key:'chat'})
  const msg=run({...base,tool:'compose',app:'微信'},{adapters:{compose:()=>({send:{to:'文件传输助手',body:'测试'},show:true})}})
  assert.ok(mobile.wechat(msg))
  core.event('screen-result:'+commands[0].id+':ok',{version:1,display:'secondary',operation:'messages.send',attempted:true,evidence:'share'})
  assert.equal(commands.length,2)
  assert.equal(agent.snapshot()[0].status,'pending')
  assert.equal(agent.snapshot()[0].runId,commands[1].id)
  const second=agentRuntime({file}),restored=companionCore({agent:second},{cancel(){}},state)
  const id=commands[1].id
  restored.event('screen-verified:'+id)
  restored.event('screen-moved:'+id)
  restored.event('screen-result:'+id+':ok',{version:1,operation:'chat.open',attempted:false,evidence:'bubble',display:'main'})
  assert.equal(second.snapshot()[0].status,'completed')
  assert.equal(commands.length,2)
})
test('飞书切换等价读取路径并保留分页所属接口',async()=>{
  const calls=[]
  const cli=async args=>{
    if(args[0]==='auth')return {identities:{user:{openId:'me'}}}
    calls.push(args[1])
    if(args[1]==='+chat-list')return {data:{chats:[{chat_id:'oc_a'}]}}
    if(args[1]==='+chat-messages-list')throw Error('unavailable')
    assert.equal(args[args.indexOf('--chat-id')+1],'oc_a')
    return {data:{messages:[],page_token:'next',has_more:true}}
  }
  const agent=agentRuntime(),feishu=feishuTransport({cli,accounts:()=>[{me:'me'}]})
  const run=taskHub({memory:{agent},clients:{feishu}}).turn({key:'read'})
  const req={...base,tool:'feishu',operation:'chats.list',workSpace:['alpha']}
  const target=(await run(req)).data.items[0].ref
  const list={...req,operation:'messages.list',target}
  const first=await run(list)
  assert.equal(first.meta.partial,true)
  await run({...list,cursor:first.meta.cursor})
  await run(list)
  assert.deepEqual(calls,['+chat-list','+chat-messages-list','+messages-search','+messages-search','+messages-search'])
})
test('验收模型无工具权限，缺证据、敏感信息、返回格式不符均不算成功',async()=>{
  const opts={key:async()=>'test',request:async(_,r)=>{
    assert.equal(JSON.parse(r.body).tools,undefined)
    return Response.json({choices:[{message:{content:'{"status":"partial"}'}}]})
  }}
  assert.equal(await reviewWork({goal:'目标',brief:'只完成部分'},opts),'partial')
  assert.equal(await reviewWork({goal:'目标',brief:'验证码'},{key:assert.fail}),'unverified')
  assert.equal(await reviewWork({goal:'目标',brief:'处理完毕'},{...opts,request:async()=>Response.json({})}),'unverified')
})
test('模型提前结束时，验收要求补齐原始计划，复核样本单独统计',async()=>{
  const root=dir(),agent=agentRuntime({file:root+'/private/runtime.json'})
  const run=taskHub({memory:{agent},clients:{folo:async args=>args[0]==='timeline'?{entries:[entry]}:entry}}).turn({key:'goal'})
  let ref
  const think=voiceMind({models:['deepseek-flash'],key:async()=>'test',request:async(_,o)=>{
    const {messages}=JSON.parse(o.body)
    const last=messages.at(-1)
    let message
    if(last.role==='user')message=call('folo',{...base,operation:'timeline.list',milestones:['timeline.list','entries.get']})
    else if(last.role==='system')message=call('folo',{...base,operation:'entries.get',target:ref})
    else {
      const data=JSON.parse(last.content).data
      if(data.items)ref=data.items[0].ref
      message=call('reply',{answer:data.content||'只看了标题',assessment:'completed'})
    }
    return Response.json({choices:[{message}]})
  }})
  const result=await think({utterance:'读完第一篇'},{runtime:run.runtime,query:run})
  assert.equal(result.answer,'测试内容')
  const id=agent.snapshot()[0].goalId
  assert.equal((await listTasks(['--stats'],root)).stats.wrongRate,null)
  assert.equal((await listTasks([id,'--review','wrong'],root)).stats.completed,0)
  assert.equal((await listTasks(['--stats'],root)).stats.wrongRate,1)
  assert.equal((await listTasks([id,'--review','correct'],root)).stats.wrongRate,0)
})
test('手机离线时生成的跟踪 ID 不能当作派发成功',async()=>{
  const agent=agentRuntime()
  const run=taskHub({memory:{agent},core:{},version:()=>0}).turn({key:'offline'})
  const result=run({...base,tool:'mobile',app:'微信',operation:'start'})
  assert.ok(result.runId)
  assert.equal(agent.snapshot()[0].status,'unverified')
})

test('手机改道只标记正在执行的目标，收到验收回执才计为恢复',()=>{
  const agent=agentRuntime()
  const runId=randomUUID()
  const result=agent.session('replan').run({...base,tool:'mobile',operation:'start'}, {},
    ()=>({id:'mobile:'+runId,runId}))
  assert.equal(result.runId,runId)
  agent.replan('another-run')
  assert.equal(reliability(agent.snapshot()).troubled,0)
  agent.replan(runId)
  agent.replan(runId)
  assert.equal(reliability(agent.snapshot()).troubled,1)
  assert.equal(reliability(agent.snapshot()).recovered,0)
  agent.settle('mobile',runId,'completed')
  assert.equal(reliability(agent.snapshot()).recovered,1)
})

test('同一手机运行在两分钟后仍等待，重启保留暂停，只有同一任务回执能完成',()=>{
  const file=dir(),id=randomUUID(),taskId='mobile:'+id
  let now=0
  const boot=()=>agentRuntime({file,now:()=>now})
  let agent=boot()
  agent.session('life').run({tool:'mobile',operation:'start'},{},()=>({id:taskId,runId:id,deadline:1800000}))
  now=121000
  assert.equal(agent.snapshot()[0].status,'pending')
  agent.settle('mobile',id,'paused',taskId,1800000)
  agent=boot()
  assert.equal(agent.snapshot()[0].status,'paused')
  agent.settle('mobile',id,'pending',taskId,1800000)
  agent.settle('mobile',id,'completed','mobile:other')
  assert.equal(agent.snapshot()[0].status,'pending')
  now=1800001
  assert.equal(agent.snapshot()[0].status,'unverified')
  agent.settle('mobile',id,'completed',taskId)
  agent.settle('mobile',id,'failed',taskId)
  assert.equal(boot().snapshot()[0].status,'completed')
  const history=[{id:taskId,runId:id,state:'receipt'},{id:taskId,runId:'other',state:'receipt'}]
  assert.deepEqual(agent.projectMobile(history).map(x=>x.state),['verified','receipt'])
})
test('发送已确认但未核实聊天页为部分完成，重启不重发，旧回执不能覆盖新结果',()=>{
  const file=dir(),state=dir(),agent=agentRuntime({file})
  const core=companionCore({agent},{cancel(){}},state)
  const commands=[]
  core.bind(Object.assign(new EventEmitter(),{readyState:1,terminate(){},send:s=>commands.push(JSON.parse(s.slice(7)))}))
  const mobile=mobileOpration(core,{})
  const run=taskHub({memory:{agent},core,mobile}).turn({key:'chat-partial'})
  const msg=run({...base,tool:'compose',app:'微信'},{adapters:{compose:()=>({send:{to:'文件传输助手',body:'测试'},show:true})}})
  mobile.wechat(msg)
  core.event('screen-result:'+commands[0].id+':ok',{version:1,display:'secondary',operation:'messages.send',attempted:true,evidence:'share'})
  core.event('screen-moved:'+commands[1].id)
  core.event('screen-result:'+commands[1].id+':ok',{version:1,display:'main',operation:'chat.open',attempted:false,evidence:'picker'})
  assert.equal(core.taskHistory()[0].state,'partial')
  assert.equal(agent.snapshot()[0].status,'partial')
  core.close()
  const restored=companionCore({agent:agentRuntime({file})},{cancel(){}},state)
  restored.event('screen-result:'+commands[0].id+':ok')
  assert.equal(restored.taskHistory()[0].state,'partial')
  assert.equal(restored.plans.size,0)
  assert.equal(commands.length,2)
  restored.close()
})

test('派发后回执入账前崩溃，按原派发键找回工作编号，重启不重派',()=>{
  const file=dir()
  const first=agentRuntime({file})
  first.session('handover').run(work,{},()=>new Promise(()=>{}))
  const recovered=agentRuntime({file})
  const {goalId}=recovered.snapshot()[0]
  assert.equal(recovered.snapshot()[0].status,'unverified')
  recovered.reconcileWork([{id:22,root:9,key:goalId+'0000',state:'running'}])
  const replay=agentRuntime({file})
  assert.equal(replay.snapshot()[0].status,'pending')
  assert.equal(replay.session('handover').run(work,{},assert.fail).taskId,'work:9')
  replay.settle('work',22,'completed','work:9')
  assert.equal(replay.snapshot()[0].status,'completed')
})
