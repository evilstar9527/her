import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {STATE_DIR} from '../src/infrastructure/config.mjs'
import {horizon} from '../src/tasks/horizon.mjs'
import {taskHub} from '../src/tasks/hub.mjs'
import {agentRuntime} from '../src/tasks/runtime.mjs'
import {taskDialog} from '../src/tasks/dialog.mjs'
import {listTasks} from '../src/tasks/list.mjs'
import {voiceMind} from '../src/mind/dialogue.mjs'

const day=86400000
const original='连续三天跟踪 FOLO 未读，最后给我汇总'
const create={tool:'plan',operation:'start',authorization:original,goal:'三天汇总',context:'',workSpace:['personal']}
const read={action:'read',reason:'取样',milestones:['收集','核对'],request:{tool:'folo',operation:'unread.count',workSpace:['personal'],goal:'查看未读',context:''}}
const finish={action:'finish',reason:'汇总',milestones:[],result:'已完成阶段汇总'}
const wait={action:'wait',nextMinutes:1440,reason:'等待下一天',milestones:['明天继续']}
function env({decide,review=async()=>'completed',authorize=async()=>true,folo,world,extra,mobile,planSubmit,workDetail}={}){
  const dir=mkdtempSync(join(STATE_DIR,'days-'))
  let time=Date.parse('2026-12-18T17:00:00+08:00'),version=0,n=0,service
  const now=()=>time,epoch=()=>version
  const boot=()=>{
    service?.close()
    const agent=agentRuntime({file:join(dir,'private/runtime.json'),now,epoch})
    const memory={...extra,agent,memoryEpoch:epoch,planSubmit,taskObserve:()=>[]}
    const core={snapshot:()=>({active:[],recent:[]})}
    const hub=taskHub({mobile,memory,core,external:async()=>({items:[]}),clients:{world,folo:folo??(async()=>({count:++n}))}})
    service=memory.horizon=horizon({file:join(dir,'private/plans.json'),now,epoch,agent,
      execute:hub.execute,workDetail,decide,review,authorize})
    const start=()=>hub.turn({key:'once',utterance:original})(create)
    return {service,agent,hub,start}
  }
  return {dir,boot,advance:(ms=day)=>time+=ms,reset:()=>version++,calls:()=>n}
}
test('跨三天重启，不提前执行或重复取样，最后独立验收，App 与 CLI 保持同一目标',async()=>{
  const actions=[read,wait,read,wait,read,finish]
  const x=env({decide:async()=>actions.shift(),review:async({goal,steps})=>{
    assert.equal(goal,original)
    assert.deepEqual(steps.evidence.map(e=>JSON.parse(e.evidence).count),[1,2,3])
    return 'completed'
  }})
  const {start}=x.boot()
  const {taskId}=await start()
  assert.equal((await start()).status,'blocked')
  for(let i=0;i<3;i++){
    const a=x.boot()
    await Promise.all([a.service.tick(),a.service.tick()])
    assert.equal(x.calls(),i+1)
    await x.boot().service.tick()
    if(i<2){
      x.advance(day-1)
      await x.boot().service.tick()
      assert.equal(x.calls(),i+1)
      x.advance(1)
    }
  }
  const {hub,agent}=x.boot()
  const {plan}=await hub.detail(taskId)
  assert.equal(plan.verified,3)
  assert.equal(plan.stages.length,3)
  assert.deepEqual(plan.remaining,[])
  assert.equal(plan.nextAt,null)
  assert.ok(!JSON.stringify(plan).includes('evidence'))
  assert.equal((await hub.detail(taskId)).original,original)
  assert.equal((await hub.detail(taskId)).runs[0].result,finish.result)
  assert.equal((await hub.overview()).list.items.filter(x=>x.id===taskId&&x.state==='completed').length,1)
  assert.equal((await listTasks([taskId],x.dir)).items.length,1)
  assert.equal(agent.snapshot().find(x=>x.taskId===taskId).status,'completed')
})
test('重启后跟进同一次工作，不按新任务重发，收到终态才进入下一阶段',async()=>{
  let n=0
  const proposal={...read,action:'work',request:{...read.request,tool:'work',operation:'start'}}
  const x=env({decide:async data=>data.evidence.length?finish:proposal,
    planSubmit:async()=>{n++;return {pending:true,id:'work:8',runId:8}},
    workDetail:()=>[{runId:8,status:'进行中',result:'已核对'}]})
  const {service,start}=x.boot()
  await start()
  await service.tick()
  x.advance(60001)
  const restored=x.boot()
  await restored.service.tick()
  assert.equal(n,1)
  assert.equal(restored.service.detail(restored.service.rows()[0].id).plan.stages[0].taskId,'work:8')
  restored.agent.settle('work',8,'completed','work:8')
  x.advance(60001)
  await restored.service.tick()
  await restored.service.tick()
  assert.equal(restored.service.rows()[0].state,'completed')
  assert.equal(n,1)
})
test('暂停使正在生成的旧方案失效，重启仍暂停，追加要求再恢复，清除记忆后失效',async()=>{
  const pending=Promise.withResolvers()
  const x=env({decide:()=>pending.promise})
  const {start,service,hub}=x.boot()
  const {taskId}=await start()
  const p=service.tick()
  const dialog=taskDialog({file:join(x.dir,'turns.json'),lookup:hub.detail,apply:hub.change})
  const {revision}=await dialog.detail(taskId)
  const response=await dialog.send(taskId,{revision,action:'pause',key:'a'.repeat(18),text:'先暂停'})
  assert.equal(response.code,200)
  pending.resolve(read)
  await p
  assert.equal(x.calls(),0)
  const restored=x.boot().service
  assert.equal(restored.rows()[0].state,'paused')
  restored.change(taskId,restored.detail(taskId).version,'add','只统计总数')
  await restored.tick()
  assert.equal(x.calls(),1)
  x.reset()
  await restored.tick()
  assert.equal(restored.rows().length,0)
})
test('失败后能改方案，整体证据不足不允许完成，跨范围和写入请求未执行',async()=>{
  let count=0
  const actions=[{...read,request:{...read.request,operation:'subscriptions.list'}},read,finish,
    {...read,request:{...read.request,tool:'feishu',workSpace:['alpha'],operation:'calendar.list'}},
    {...read,request:{...read.request,operation:'entries.markRead',target:'entry:other',authorization:'授权'}}]
  const x=env({decide:async()=>actions.shift(),folo:async()=>{if(!count++)throw Error('scope');return {count:5}},review:async()=>'partial'})
  const {service,start}=x.boot()
  await start()
  for(let i=0;i<5;i++){await service.tick();x.advance(300000)}
  assert.equal(count,2)
  assert.notEqual(service.rows()[0].state,'completed')
  assert.equal(JSON.parse(readFileSync(join(x.dir,'private/plans.json'))).rows[0].history[0].error,'scope')
})
test('模型委派工具同时可用于语音与文字，缺少原话授权不落计划',async()=>{
  const {tool,...params}=create
  const think=voiceMind({key:async()=>'test',request:async()=>Response.json({choices:[{message:{tool_calls:[{function:{name:tool,arguments:JSON.stringify(params)}}]}}]})})
  for(const textChannel of [true,false])assert.equal((await think({utterance:original},{runtime:true,textChannel})).execution.tool,'plan')
  const {service,hub}=env().boot()
  assert.equal((await hub.turn({key:'bad',utterance:'你好'})(create)).status,'blocked')
  assert.equal(service.rows().length,0)
})
test('长期计划详情输入问题不会被误当成新要求，可以直接取消后续安排',async()=>{
  const {service,start,hub}=env({decide:async()=>wait}).boot()
  const {taskId}=await start()
  await service.tick()
  const dialog=taskDialog({file:join(STATE_DIR,'plan-dialog.json'),lookup:hub.detail,apply:hub.change,
    think:async(_,text)=>text==='进展如何' ? {action:'reply',answer:'等待下一天'} : {action:'stop'}})
  const before=await dialog.detail(taskId)
  assert.match(before.runs[0].result,/下次检查/)
  const ask=await dialog.send(taskId,{action:'direct',key:'a'.repeat(17),revision:before.revision,text:'进展如何'})
  assert.equal(ask.code,200)
  assert.equal(service.detail(taskId).version,before.version)
  const stop=await dialog.send(taskId,{action:'direct',key:'b'.repeat(17),revision:ask.data.revision,text:'停止整个计划'})
  assert.equal(stop.code,200)
  assert.equal(service.rows()[0].state,'cancelled')
})
test('SQLite 启动、跨进程重新装配、旧副本不覆盖计划',async()=>{
  const {migrate}=await import('../src/infrastructure/storage/state.mjs')
  const {writeFileSync}=await import('node:fs')
  const {executionRuntime}=await import('../src/core/execution.mjs')
  migrate()
  const start=()=>executionRuntime({agent:agentRuntime({file:join(STATE_DIR,'private/runtime.json')})},join(STATE_DIR,'voice'))
  const first=start()
  const {taskId}=await first.textHub.turn({key:'sqlite-plan',utterance:original})(create)
  first.close()
  writeFileSync(join(STATE_DIR,'private/plans.json'),'{"rows":[]}')
  const second=start()
  try{
    assert.equal((await second.memory.taskDialog.detail(taskId)).original,original)
  }finally{second.close()}
})
test('错误工具范围被拦截，下一次规划收到限制说明，可改用授权工具',async()=>{
  let n=0
  const x=env({decide:async data=>{
    if(!n++)return {...read,request:{...read.request,tool:'feishu',workSpace:['alpha'],operation:'calendar.list'}}
    assert.match(data.last,/未授权的工作范围/)
    return read
  }})
  const {service,start,agent}=x.boot()
  await start()
  await service.tick()
  assert.equal(agent.snapshot().length,1)
  x.advance(120000)
  await service.tick()
  assert.equal(x.calls(),1)
  assert.equal(agent.snapshot().at(-1).tool,'folo')
})

test('同一注册表，自选读取顺序，跨七天分开取证，单个来源失败仅重查缺项',async()=>{
  let calls=0,checks=0
  const world=async at=>++calls===1?[]:[{source:'网页搜索',category:'科技',published:at,title:'News',summary:'public news',host:'news.example'}]
  const x=env({world,decide:async({checkpoints,evidence},tools)=>{
    const day=checkpoints.length+1
    assert.ok(tools.some(x=>x.function.name==='web'))
    const today=evidence.filter(x=>x.time.startsWith('2026-12-'+(17+day))&&x.status==='completed')
    if(!today.some(x=>x.tool==='folo'))return read
    if(!today.some(x=>x.tool==='web'))return {...read,action:'execute',request:{...read.request,tool:'web',operation:'news.search'}}
    return day===7?finish:{...wait,result:'今日动态 '+day,adjustment:'根据新消息调整重点'}
  },review:async({steps})=>{checks++;assert.equal(steps.checkpoints.length,6);return 'completed'}})
  const {start}=x.boot()
  const {taskId}=await start()
  for(let i=1;i<=7;i++){
    await x.boot().service.tick()
    await x.boot().service.tick()
    if(i===1)await x.boot().service.tick()
    const svc=x.boot().service
    await svc.tick()
    const p=svc.detail(taskId).plan
    assert.equal(p.verified,i*2)
    assert.equal(checks,i===7?1:0)
    x.advance(day-1)
    await x.boot().service.tick()
    assert.equal(x.calls(),i)
    assert.equal(calls,i+1)
    x.advance(1)
  }
  assert.equal(x.boot().service.rows()[0].state,'completed')
})

test('旧版观察原地迁移，首日报告、唤醒、证据及 ID 不变，同日重启不触发读取',async()=>{
  const {migratePlans}=await import('../src/tasks/plan-migration.mjs')
  const {writeFileSync}=await import('node:fs')
  const x=env({decide:async()=>read})
  const {taskId}=await x.boot().start()
  const file=join(x.dir,'private/plans.json')
  const db=JSON.parse(readFileSync(file)),p=db.rows[0]
  Object.assign(p,{watchDays:7,reports:[{date:'2026-12-18',report:'日报一'}],nextAt:p.created+day,
    history:[{at:p.created,stage:'首日',status:'completed',evidence:'37'}]})
  writeFileSync(file,JSON.stringify(db))
  const service=x.boot().service
  await service.tick()
  assert.equal(x.calls(),0)
  const saved=JSON.parse(readFileSync(file))
  assert.equal(migratePlans(saved),false)
  assert.equal(saved.rows[0].schedule.until,'2026-12-24')
  assert.equal(saved.rows[0].checkpoints[0].result,'日报一')
  assert.deepEqual(saved.rows[0].history,p.history)
  assert.equal(service.detail(taskId).plan.nextAt,p.nextAt)
  assert.equal(service.detail(taskId).plan.verified,1)
})

test('普通和持续执行复用原生工具参数，按授权和设备连接动态提供工具',async()=>{
  const {planNext}=await import('../src/mind/horizon.mjs')
  const liveTools=new Map()
  const {hub}=env({extra:{liveTools},mobile:{wechat(){},dispatch(){}}}).boot()
  const list=()=>hub.execute.tools(['personal','alpha'])
  const names=()=>list().map(x=>x.function.name)
  assert.ok(!names().includes('inbox'))
  liveTools.set('inbox',()=>{})
  const {executionTools}=await import('../src/tasks/contract.mjs')
  assert.deepEqual(names(),executionTools.map(t=>t.function.name).filter(n=>!['plan','confirm'].includes(n)))
  const proposal=await planNext({milestones:[]},list(),{key:async()=>'test',call:async(_,body)=>{
    assert.ok(body.tools.some(t=>t.function.name==='checkpoint'))
    return Response.json({choices:[{message:{tool_calls:[{function:{name:'memory',arguments:JSON.stringify({
      goal:'检索',context:'',operation:'get',query:'关注',workSpace:['personal']})}}]}}]})
  }})
  assert.equal(proposal.request.tool,'memory')
  assert.equal(proposal.request.query,'关注')
})

test('跨轮次复用提醒读取的版本，沿用原始执行器',async()=>{
  let tasks=[{id:5,rev:1,title:'核对',at:Date.now()}]
  const actions=['list','cancel'].map(operation=>({...read,request:{...read.request,tool:'reminder',operation,...(operation==='cancel'?{target:'reminder:5'}:{})}}))
  const x=env({extra:{reminders:()=>tasks,changeReminder:()=>{tasks=[];return '已取消'}},decide:async()=>actions.shift()})
  const {service,start}=x.boot()
  await start()
  await service.tick()
  await service.tick()
  assert.equal(tasks.length,0)
  assert.equal(service.rows()[0].verified,2)
})

test('模型同轮选择多个来源时逐步保存，过滤重复，读写混合不派发',async()=>{
  const {planNext}=await import('../src/mind/horizon.mjs')
  const web={...read.request,tool:'web',operation:'news.search',topic:'科技'}
  let proposals=[read.request,web,web]
  const model={key:async()=>'test',call:async()=>Response.json({choices:[{message:{
    tool_calls:proposals.map(({tool,...args})=>({function:{name:tool,arguments:JSON.stringify(args)}}))
  }}]})}
  const x=env({decide:(data,tools)=>planNext(data,tools,model),world:async at=>[
    {source:'网页搜索',category:'科技',published:at,title:'news',summary:'text',host:'example.org'}]})
  const {service,start,agent}=x.boot()
  const {taskId}=await start()
  await service.tick()
  assert.equal(service.detail(taskId).plan.verified,2)
  assert.deepEqual(agent.snapshot().map(x=>x.tool),['plan','folo','web'])
  proposals=[web,{...web,topic:undefined,tool:'reminder',operation:'add',title:'x',at:'2026-12-24 10:00'}]
  await service.tick()
  assert.equal(agent.snapshot().length,3)
  assert.match(service.detail(taskId).plan.note,/一批只能/)
})

test('模型不能自行确认、嵌套计划、扩大工作范围或执行未授权写操作',async()=>{
  const actions=[{...create},{...read.request,tool:'confirm',operation:'approve'},
    {...read.request,tool:'feishu',operation:'calendar.list',workSpace:['alpha']},
    {...read.request,tool:'memory',operation:'put',value:'x'}]
  const x=env({decide:async()=>({...read,request:actions.shift()}),authorize:async()=>false})
  const {service,start,agent}=x.boot()
  await start()
  while(actions.length){await service.tick();x.advance(day)}
  assert.equal(agent.snapshot().length,1)
  assert.equal(service.rows()[0].state,'blocked')
})
test('长期规划期间上下文被纠正，过期决定不执行，下一次重新读取',async()=>{
  let version=1
  const e=env({extra:{contextRevision:()=>version,contextFor:({exclude})=>({version,exclude})},
    decide:async data=>{
      assert.equal(data.context.version,version)
      assert.ok(data.context.exclude.startsWith('plan:'))
      if(version===1)version++
      return read
    }})
  const {start,service}=e.boot()
  await start()
  await service.tick()
  assert.equal(e.calls(),0)
  e.advance(60000)
  await service.tick()
  assert.equal(e.calls(),1)
  service.close()
})

test('首轮只读计划沿用到后台，重启后按已核实的结果决定下一步，不重做',async()=>{
  let plans=0
  const x=env({decide:async()=>{plans++;return wait}})
  const {hub}=x.boot()
  const {context,...step}=read.request
  await hub.turn({key:'seed',utterance:original})({...create,initialReads:[step],milestones:read.milestones})
  await x.boot().service.tick()
  assert.equal(x.calls(),1)
  assert.equal(plans,0)
  await x.boot().service.tick()
  assert.equal(x.calls(),1)
  assert.equal(plans,1)
})
test('混入越权首步时整批失效，后台根据授权重新规划',async()=>{
  let plans=0
  const x=env({decide:async()=>{plans++;return wait}})
  const {hub,service}=x.boot()
  const {context,...step}=read.request
  await hub.turn({key:'unsafe',utterance:original})({...create,initialReads:[step,{...step,tool:'work',operation:'start'}]})
  await service.tick()
  assert.equal(x.calls(),0)
  assert.equal(plans,1)
})
test('重启后等待回执的三个目标仍占名额，第四个只在有空位时启动',async()=>{
  let launched=0
  const x=env({decide:async data=>data.evidence.length?wait:
    {...read,request:{...read.request,tool:'work',operation:'start',goal:data.goal}},
    planSubmit:async()=>({pending:true,id:'work:'+(++launched),runId:launched})})
  const {hub,service}=x.boot()
  for(let i=1;i<=4;i++){
    const goal='跟进 '+i
    await hub.turn({key:goal,utterance:goal})({...create,authorization:goal,goal})
  }
  await service.tick()
  assert.equal(launched,3)
  const restored=x.boot()
  await restored.service.tick()
  assert.equal(launched,3)
  restored.agent.settle('work',1,'completed','work:1')
  x.advance(60001)
  await restored.service.tick()
  await restored.service.tick()
  assert.equal(launched,4)
})
