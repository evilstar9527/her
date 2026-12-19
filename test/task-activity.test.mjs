import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {join} from 'node:path'
import {companionCore} from '../src/core/mobile.mjs'
import {taskHub} from '../src/tasks/hub.mjs'
import {taskDialog} from '../src/tasks/dialog.mjs'
import {recentTasks} from '../src/tasks/continuity.mjs'
import {mobileDialogue} from '../src/tools/mobile/dialogue.mjs'
import {screens} from '../src/tools/mobile/screen.mjs'
import {planner} from '../src/tools/mobile/planner.mjs'
import {continuation,checkpoint} from '../src/tools/mobile/lifetime.mjs'

const file=()=>join(process.env.HER_HOME,randomUUID()+'.json')
const send={tool:'compose',app:'微信',to:'演示',body:'测试正文'}
const retry={tool:'compose',continuation:true,retry:true}
const refused={operation:'messages.send',status:'not_attempted',attempted:false}

test('进度追问、其他任务和迟到的未发回执可交错，重试仍绑定原联系人',async()=>{
  for(const mode of ['before','after','unknown','other','clear','changed','expired','implicit']){
    let now=0
    const queue=[send,null,{tool:'mobile'},retry]
    const d=mobileDialogue(null,{clock:()=>now,think:async()=>{
      const execution=queue.shift()
      return execution?{execution}:{answer:'还在处理'}
    }})
    const first=await d.resolve('给演示发微信说测试正文')
    first.dispatched()
    await d.resolve('进度呢',{read:{isolatedRead:()=>true}})
    if(mode==='before')first.onReceipt('',refused)
    await d.resolve('继续查水果',{read:{execute:()=>({})}})
    if(mode==='clear')d.clear()
    if(mode==='other'){
      queue.unshift({...send,to:'其他人'})
      await d.resolve('给其他人发微信说测试正文')
    }
    if(mode!=='before')first.onReceipt('',mode==='unknown'?{status:'unknown',attempted:true}:refused)
    if(mode==='expired')now+=91000
    if(mode==='changed')queue[0]={...retry,to:'另一位'}
    if(mode==='implicit')queue[0]={...retry,to:'演示',retry:false}
    const result=await d.resolve('再给演示或另一位试一次')
    if(['before','after'].includes(mode))assert.deepEqual(result.send,{to:send.to,body:send.body})
    else assert.equal(result.send,undefined,mode)
  }
})

test('从实时状态到查进度、详情和重启后都能查到执行证据，未把正文和原始控件带入日志',async()=>{
  const storage=file(),id=randomUUID(),taskId='mobile:'+id
  const reason='微信聊天标题或输入框没有核对通过，没有发送。'
  const memory={taskDialog:taskDialog({file:file()})}
  memory.taskDialog.remember(taskId,'给演示发微信说测试正文',send)
  const boot=()=>companionCore(memory,{cancel(){}},storage)
  let core=boot()
  try{
    core.track(id,{taskId,app:'微信',wechatTarget:send})
    for(const op of ['search','query','query','私人页面'])core.observeStep(id,op)
    assert.match(core.taskHistory()[0].execution,/查找搜索入口.*搜索联系人×2/)
    core.event('screen-result:'+id+':'+reason,{...refused,version:1,display:'secondary',evidence:'none'})
    core.close()
    core=boot()
    const hub=taskHub({core,memory})
    const frame=hub.capture()
    const recent=recentTasks(frame.board,memory.taskDialog)
    assert.equal(recent[0].recipient,'演示')
    assert.equal(recent[0].receipt,'not_attempted')
    const result=await hub.execute({tool:'observe',scope:'mobile',goal:'查进度',query:'演示',context:''})
    assert.equal(result.items[0].id,taskId)
    assert.ok(result.items[0].summary.includes(reason))
    const detail=await hub.detail(taskId)
    assert.match(detail.runs[0].result,/核对通过.*\n.*搜索联系人/)
    assert.doesNotMatch(JSON.stringify([recent,frame.observed,result,detail.runs]),/测试正文|私人页面/)
  }finally{core.close()}
})

test('重复原地点击先评估并修订路线，恢复进程保留障碍和任务条件',async()=>{
  const task={app:'示例',objective:true,readOnly:true,goal:'预算15元，300克',semantic:{}}
  const job=checkpoint('a',task,100)
  Object.assign(job,{steps:10,causes:['loop'],activity:[{op:'scroll',count:3}]})
  const resume=continuation({...task,job},200)
  assert.match(resume.context.progress,/操作循环.*下翻×3/)
  let audit
  const plan=planner(async(_,v)=>{
    if(!v.proposal)return {}
    audit=v
    return {verdict:'replan',strategy:'改用搜索',cause:'loop',evidence:[0]}
  },resume,file())
  const action={op:'tap',id:0}
  const input={nodes:[{...action,label:'分类',ops:['tap']}],history:[],allowed:[['tap',0]],journey:{here:[{...action,result:'unchanged'}]}}
  await plan.prepare(input)
  assert.equal((await plan.evaluate(input,action)).op,'wait')
  assert.equal(audit.goal,task.goal)
  assert.equal(audit.revisit,true)
  await plan.prepare(input)
  assert.equal(input.plan.strategy,'改用搜索')
})

test('推理失败只重读最新页面，下一步不沿用旧坐标',async()=>{
  let failed=false
  const s=screens(async(_,v)=>{
    if(!failed){failed=true;throw Object.assign(Error(),{inference:true})}
    return {op:'tap',id:v.nodes.find(n=>n.label==='入口').id}
  })
  const {id}=s.start({app:'示例',objective:true,readOnly:true,goal:'查看示例',semantic:{permission:{}}})
  try{
    const entry={label:'入口',ops:['tap'],navigation:true}
    assert.equal((await s.next({id,step:0,nodes:[entry]})).op,'wait')
    const next=await s.next({id,step:1,nodes:[{label:'旧位置',ops:[]},entry]})
    assert.equal(next.op,'tap')
    assert.equal(next.id,1)
  }finally{s.cancel(id)}
})
