import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {mkdtempSync,mkdirSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {STATE_DIR} from '../src/infrastructure/config.mjs'
import {request,executionTools} from '../src/tasks/contract.mjs'
import {taskHub} from '../src/tasks/hub.mjs'
import {sessions} from '../src/tasks/sessions.mjs'
import {chooseRoute} from '../src/tasks/work-route.mjs'
import {listTasks} from '../src/tasks/list.mjs'
import {mobileOpration,screens} from '../src/tools/mobile/index.mjs'
import {companionCore} from '../src/core/mobile.mjs'

const start={tool:'work',operation:'start',goal:'比对登录实现',context:'个人背景不要转发'}
const observe={tool:'observe',goal:'查看进展',context:'',scope:'all'}
test('每个执行器共用目标和上下文，结构校验拒绝越权参数',()=>{
  for(const t of executionTools)assert.deepEqual(t.function.parameters.required.slice(0,2),['goal','context'])
  assert.throws(()=>request({...start,cart:'加入'}))
  assert.throws(()=>request({...start,project:['../outside']}))
  assert.throws(()=>request({...start,goal:'   '}))
  assert.throws(()=>request({...start,operation:'delete'}))
})
test('单项目、多项目以及跨机器的一个目标只提交一次，不外带私人背景',async()=>{
  const calls=[]
  const core={jobs:{draft:async(...args)=>calls.push(args)},watch:p=>p}
  const hub=taskHub({core,memory:{voiceSubmit(){}}})
  const task=request({...start,project:['demo_backend','demo-backend','demo-ios']})
  assert.equal(await chooseRoute(task,{}),'ubuntu')
  assert.equal(await chooseRoute({...start,project:'studio-sever'},{}),'codex')
  assert.equal(await chooseRoute({...start,project:['studio-server','demo-ios']},{}),'codex')
  await hub.execute(task,{key:'u',utterance:'比对登录实现'})
  assert.equal(calls.length,1)
  assert.deepEqual(calls[0].at(-1),['demo-backend','demo-ios'])
  assert.doesNotMatch(JSON.stringify(calls),/个人背景/)
})
test('会话检索只返回可观察的元数据，无法控制外部任务或已切换的运行',async()=>{
  const providers={local:async()=>[{id:'private',title:'用户机密原话',cwd:'/home/me/studio/server',updated_at:100}],
    herdr:async()=>[{agent:'claude-code',address:'192.0.2.10/t3',cwd:'/home/ubuntu/demo_backend',status:'working'}]}
  const core={snapshot:()=>({recent:[],active:[]}),jobs:{manage:assert.fail}}
  const memory={taskControl(){},taskObserve:()=>[],taskRevision:()=>2}
  const hub=taskHub({core,memory,external:r=>sessions(r,providers)})
  const {items}=await hub.execute({...observe,project:['demo-backend','studio-server']})
  assert.deepEqual(items.map(x=>x.host),['Ubuntu','Mac'])
  assert.doesNotMatch(JSON.stringify(items),/用户机密|private|\/home|13\.229/)
  assert.ok(items.every(x=>x.readOnly))
  assert.match(hub.execute({...start,operation:'stop',target:items[0].id},{observed:items,utterance:'停'}).literal,/可管理/)
  const old={id:'work:3',runId:3}
  memory.taskObserve=()=>[{...old,runId:6}]
  assert.match(hub.execute({...start,operation:'resume',target:old.id},{observed:[old],revision:2,utterance:'继续'}).literal,/变化/)
})
test('陌生应用无预设路线，模型看见目标、上下文和变化，设备回执才完成',async t=>{
  const seen=[]
  const screen=screens(async(_,input)=>{
    seen.push(input)
    return seen.length===1?{op:'tap',id:0,expected:'回廊'}:{op:'done',id:0,summary:'回廊有新展览'}
  })
  const core=companionCore({},screen)
  const worker=Object.assign(new EventEmitter(),{readyState:1,send(){},terminate(){}})
  core.bind(worker)
  t.after(()=>core.close())
  const hub=taskHub({core,memory:{},mobile:mobileOpration(core,screen)})
  hub.execute({tool:'mobile',app:'城市画廊',goal:'看新展览',context:'偏好油画',operation:'start'},{utterance:'看新展览'})
  const [id]=core.plans.keys()
  const action=await screen.next({id,step:0,nodes:[{label:'星光入口',ops:['tap'],navigation:true}]})
  assert.equal(action.op,'tap')
  assert.equal(seen[0].context,'偏好油画')
  assert.equal((await screen.next({id,step:1,nodes:[{label:'回廊有新展览',ops:[]}]})).op,'done')
  assert.match(seen[1].transition,/出现/)
  assert.equal(core.taskHistory()[0].state,'running')
  core.event('screen-verified:'+id)
  core.event('screen-result:'+id+':回廊有新展览')
  assert.equal(core.taskHistory()[0].state,'verified')
})
test('重启保留任务 ID 和执行记录，只能恢复只读目标，不继承授权',async t=>{
  const dir=mkdtempSync(join(STATE_DIR,'tasks-'))
  mkdirSync(join(dir,'voice'))
  const file=join(dir,'voice/continuity.json')
  const commands=[]
  function boot(){
    const screen=screens(),core=companionCore({},screen,file)
    core.bind(Object.assign(new EventEmitter(),{readyState:1,send:m=>commands.push(m),terminate(){}}))
    t.after(()=>core.close())
    return {core,hub:taskHub({core,memory:{},mobile:mobileOpration(core,screen)})}
  }
  const one=boot()
  const req={tool:'mobile',app:'美团',goal:'看看店铺',context:'私人附注',operation:'start'}
  one.hub.execute(req,{utterance:'看看店铺'})
  const record=one.core.taskHistory()[0]
  one.hub.execute({...req,operation:'stop'},{utterance:'停下'})
  one.core.close()
  const {hub,core}=boot()
  const {items}=await hub.execute({...observe,scope:'mobile',target:record.id})
  const resume={...req,operation:'resume',target:record.id,cart:'加购',access:'operate'}
  hub.execute(resume,{observed:items,utterance:'继续加购'})
  assert.equal(core.taskHistory()[0].id,record.id)
  assert.notEqual(core.taskHistory()[0].runId,record.runId)
  assert.doesNotMatch(commands.at(-1),/cart|checkout/)
  const saved=await listTasks([record.id],dir)
  assert.equal(saved.items.length,2)
  assert.doesNotMatch(JSON.stringify(saved),/私人附注|看看店铺/)
  mkdirSync(join(dir,'chat'))
  writeFileSync(join(dir,'chat/state.json'),JSON.stringify({personalWork:{jobs:[{id:12,root:1,project:['demo-ios','demo-backend']}]}}))
  assert.deepEqual((await listTasks(['--scope','ALPHA'],dir)).items[0].workSpace,['alpha'])
  assert.equal((await listTasks(['--project','demo_backend'],dir)).items[0].id,'work:1')
})

test('跨入口只记住刚刚观察的任务引用，不能换成另一次运行',async()=>{
  const rows=Array.from({length:12},(_,i)=>({id:'work:'+i,runId:i,project:['demo-ios']}))
  const core={snapshot:()=>({active:[],recent:[]})}
  const memory={taskObserve:()=>rows}
  const voice=taskHub({core,memory})
  const text=taskHub({core,memory})
  assert.equal(text.current().some(x=>x.id==='work:10'),false)
  await voice.execute({...observe,scope:'work',target:'work:10'})
  assert.equal(text.current().find(x=>x.lastObserved)?.id,'work:10')
  rows[10].runId=100
  assert.equal(text.current().some(x=>x.id==='work:10'),false)
})
test('文字和语音使用同一接口，私聊只收到回执，任务不会被存成私人事实',async()=>{
  const {conversation}=await import('../src/core/conversation.mjs')
  const {phoneInput}=await import('../src/channels/app/input.mjs')
  const {taskText}=await import('../src/mind/text.mjs')
  const calls=[]
  const memory=conversation({dir:mkdtempSync(join(STATE_DIR,'unified-')),answer:assert.fail})
  memory.voiceMind=async()=>({execution:{...start,project:['demo-ios','demo_backend']}})
  memory.voiceSubmit=()=>{}
  const core={snapshot:()=>({recent:[],active:[]}),recent:()=>null,watch:p=>p,jobs:{
    draft:async(...args)=>{calls.push(args);return {literal:'已提交给工作会话'}}}}
  const hub=taskHub({core,memory})
  memory.bindExecution(taskText(hub,memory,core))
  assert.equal((await phoneInput('对比这两个项目的登录实现',memory)).reply,'已提交给工作会话')
  assert.equal(await memory.chat('text','对比两个项目的登录实现'),'已提交给工作会话')
  assert.equal(calls.length,2)
  assert.deepEqual(calls[0].at(-1),['demo-ios','demo-backend'])
  assert.doesNotMatch(memory.voiceTurn('你好'),/登录实现/)
})
test('外部会话仅按事件报告状态，文件更新时间不表示运行中',async()=>{
  const {eventStatus}=await import('../src/tasks/sessions.mjs')
  const e=type=>JSON.stringify({type:'event_msg',timestamp:new Date().toISOString(),payload:{type}})
  assert.equal(eventStatus(e('item_completed')),'unknown')
  assert.equal(eventStatus(e('task_started')),'recent activity')
  assert.equal(eventStatus(e('task_started')+'\n'+e('task_complete')+'\n'+e('item_completed')),'done')
})

test('工作范围由模型提供，仓库由执行会话选择，旧任务按范围可查',async()=>{
  for(const name of ['work','observe']){
    const fields=executionTools.find(t=>t.function.name===name).function.parameters.properties
    assert.equal(fields.project,undefined)
    assert.deepEqual(fields.workSpace.items.enum,['alpha','studio','personal'])
  }
  const job=request({...start,workSpace:['ALPHA','alpha']})
  assert.deepEqual(job.workSpace,['alpha'])
  assert.equal(await chooseRoute(job,{}),'ubuntu')
  assert.equal(await chooseRoute({...start,workSpace:['personal'],text:'AWS'},{}),'codex')
  assert.equal(await chooseRoute({...start,workSpace:['alpha','studio']},{}),'codex')
  assert.throws(()=>request({...start,workSpace:['demo-ios']}))
  const calls=[]
  const core={jobs:{draft:async(...args)=>calls.push(args)},watch:p=>p}
  const hub=taskHub({core,memory:{voiceSubmit(){},taskSnapshot:()=>[{id:1,project:['demo-ios']},{id:2,project:['her']}]},external:async()=>({items:[],unavailable:[]})})
  await hub.execute(job,{key:'s',utterance:'核对登录'})
  assert.deepEqual(calls[0].at(-1),['alpha'])
  const r=await hub.execute({...observe,workSpace:['alpha']})
  assert.deepEqual(r.items.map(x=>x.id),['work:1'])
})
test('工作飞书首轮判断范围并沿用，混合范围不发送到 Ubuntu',async()=>{
  const thread={},job={text:'对比两个产品的登录方案'}
  const opts={key:async()=>'test',request:async()=>Response.json({choices:[{message:{content:'{"workSpace":["alpha","studio"]}'}}]})}
  assert.equal(await chooseRoute(job,thread,opts),'codex')
  assert.deepEqual(job.project,['alpha','studio'])
  assert.equal(await chooseRoute({text:'继续'},thread,{key:assert.fail}),'codex')
})

test('美团外卖别名指向同一独立屏，接管结算页只接受本轮授权',async()=>{
  const plans=[]
  const core={plans:new Map(),snapshot:()=>({active:[],recent:[]})}
  const mobile={start:p=>{plans.push(p);return {id:'a'}}}
  const hub=taskHub({core,memory:{},mobile})
  const utterance='美团外卖选不辣的咖喱鸡加入购物车，去结算后切到主屏，不要下单'
  const task={tool:'mobile',app:'美团外卖',operation:'start',access:'operate',goal:utterance,context:'',
    cart:'加入购物车',checkout:'去结算',show:'切到主屏'}
  await hub.execute(task,{utterance:'只看附近的咖喱鸡'})
  assert.equal(plans.length,0)
  await hub.execute(task,{utterance})
  assert.equal(plans[0].app,'美团')
  assert.deepEqual(plans[0].semantic.permission,{cart:true,checkout:true,showResult:true,reviewTransfer:true})
})

test('手机任务保留模型给出的只读范围，不扩大权限',async()=>{
  let plan
  const core={plans:new Map(),snapshot:()=>({active:[],recent:[]})}
  const hub=taskHub({core,memory:{},mobile:{start:p=>{plan=p;return {id:'r'}}}})
  const req={tool:'mobile',app:'美团',operation:'start',goal:'瞧瞧周围送餐的店',context:'',routine:'near'}
  await hub.execute(req,{utterance:req.goal})
  assert.equal(plan.semantic.routine,'near')
  assert.deepEqual(plan.semantic.permission,{})
  assert.throws(()=>request({...req,routine:'checkout'}))
})

test('只读目标被改写后保留原话核对对象，敏感原话不复制',async()=>{
  let plan
  const core={plans:new Map(),snapshot:()=>({active:[],recent:[]})}
  const hub=taskHub({core,memory:{},mobile:{start:p=>{plan=p;return {id:'r'}}}})
  const task={tool:'mobile',app:'B站',operation:'start',goal:'查看用户名为音乐的收藏夹',context:'不播放'}
  const utterance='看我那个叫音乐的收藏夹'
  await hub.execute(task,{utterance})
  assert.ok(plan.context.includes(utterance))
  assert.ok(plan.context.includes(task.context))
  assert.deepEqual(plan.semantic.permission,{})
  const {MASK}=await import('../src/infrastructure/util.mjs')
  await hub.execute(task,{utterance:utterance+MASK})
  assert.equal(plan.context,task.context)
})
test('会话和任务中心按最新执行去重，状态筛选先于截断，外部异常保留本地工作',async()=>{
  const jobs=Array.from({length:30},(_,i)=>({id:'work:'+i,runId:i,tool:'work',at:i,state:'replied'}))
  jobs.push({...jobs[0],runId:31,state:'running',at:40})
  const core={snapshot:()=>({recent:[],active:[]}),taskHistory:()=>[{id:'mobile:x',app:'微信',state:'verified',data:'正文'}]}
  const memory={taskObserve:()=>jobs,agent:undefined}
  const hub=taskHub({core,memory,external:async()=>({items:[{id:'codex:1',readOnly:true,status:'recent activity'}],unavailable:['Herdr']})})
  const a=await hub.execute({...observe,scope:'sessions',state:'running'})
  assert.equal(a.total,1)
  assert.equal(a.items[0].runId,31)
  assert.deepEqual(a.counts,{running:1,done:29,unknown:1,attention:0})
  const b=await hub.execute({...observe,scope:'work',state:'done'})
  assert.equal(b.total,29)
  assert.equal(b.items.length,24)
  assert.ok(b.truncated)
  assert.ok(!b.items.some(x=>x.id==='work:0'))
  const board=await hub.overview()
  assert.equal(board.tasks.total,31)
  assert.equal(board.sessions.total,1)
  assert.deepEqual(board.unavailable,['Herdr'])
  assert.doesNotMatch(JSON.stringify(board),/正文/)
})
test('同一远端目录使用 Herdr 窗格名区分执行，不泄露路径或原始输入',async()=>{
  const {items}=await sessions({},{local:async()=>[],herdr:async()=>['feed 延迟优化','/tmp/private','5'].map((pane,i)=>({
    address:'192.0.2.10/'+i,cwd:'/home/ubuntu',where:'ubuntu / '+pane,agent:'claude-code',status:'working',title:'用户原话'
  }))})
  assert.deepEqual(items.map(x=>x.title),['ubuntu · feed 延迟优化','ubuntu','ubuntu · 5'])
  assert.doesNotMatch(JSON.stringify(items),/private|用户原话|home/)
})
test('详情只查被选中的本地任务，不访问外部会话，也不将结果带入概览',async()=>{
  const memory={taskObserve:()=>[{id:'work:1',tool:'work',state:'replied'}],taskDetail:()=>[{result:'核对完成'}]}
  let calls=0
  const hub=taskHub({core:{snapshot:()=>({recent:[],active:[]})},memory,external:async()=>{calls++;return {items:[],unavailable:[]}}})
  assert.equal((await hub.detail('work:1')).runs[0].result,'核对完成')
  assert.equal(await hub.detail('work:99'),null)
  assert.equal(calls,0)
  assert.doesNotMatch(JSON.stringify(await hub.overview()),/核对完成/)
})
test('历史手机任务使用原有 ID 查看每次执行',async()=>{
  const core={snapshot:()=>({recent:[],active:[]}),taskHistory:()=>[
    {id:'old-1',app:'微信',state:'verified',at:2,learning:{steps:4,reused:2,resumes:0}},
    {id:'old-1',app:'微信',state:'interrupted',at:1}
  ]}
  const hub=taskHub({memory:{taskObserve:()=>[]},core})
  const d=await hub.detail('old-1')
  assert.equal(d.runs.length,2)
  assert.match(d.runs[0].process,/4 步/)
})

import {taskDialog} from '../src/tasks/dialog.mjs'
test('任务对话绑定卡片、区分问答和执行，重复请求和过期判断不会调整其他任务',async()=>{
  let version=1
  const calls=[]
  const d=taskDialog({lookup:async id=>({task:{id,state:'running'},actions:['pause','add'],version,runs:[]}),
    think:async(data,text)=>{
      if(text==='变化')version++
      return text==='进度？'?{action:'reply',answer:'还在运行'}:{action:'add',target:'work:2',text:'错误内容'}
    },apply:(data,action,text)=>{calls.push([data.task.id,action,text]);return '好'}})
  d.remember('work:1','最早那句话')
  d.remember('work:1','新的要求')
  const body=async text=>({text,key:crypto.randomUUID(),revision:(await d.detail('work:1')).revision,action:'chat'})
  const reply=await d.send('work:1',await body('进度？'))
  assert.equal(reply.data.turns[0].answer,'还在运行')
  assert.equal(reply.data.original,'最早那句话')
  const edit=await body('补充')
  await d.send('work:1',edit)
  await d.send('work:1',edit)
  assert.equal((await d.send('work:1',await body('变化'))).code,409)
  assert.deepEqual(calls,[['work:1','add','补充']])
  assert.equal((await d.detail('work:2')).turns.length,0)
})

test('迟到的修改、停止或新建动作均不能抢占同一个应用的新轮次',()=>{
  const existing={id:'mobile:abc',app:'示例',state:'running',runId:'new'}
  const core={plans:new Map([['new',{taskId:existing.id,app:existing.app,readOnly:true}]]),taskHistory:()=>[existing]}
  const hub=taskHub({core,memory:{},mobile:{start:assert.fail,cancel:assert.fail}})
  for(const operation of ['update','stop','start']){
    const result=hub.execute({tool:'mobile',operation,app:'示例',goal:'看最新内容',context:''},
      {utterance:'换一下',observed:[{...existing,runId:'old'}]})
    assert.equal(result.status,'blocked')
  }
})
