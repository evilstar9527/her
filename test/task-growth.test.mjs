import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {agentRuntime} from '../src/tasks/runtime.mjs'
import {growth,executions} from '../src/tasks/growth.mjs'
import {digest} from '../src/tasks/goals.mjs'
import {transitionIndex} from '../src/tasks/experience.mjs'
import {taskHub} from '../src/tasks/hub.mjs'
import {listTasks} from '../src/tasks/list.mjs'

const now=Date.now(),day=86400000
const base={tool:'folo',operation:'timeline.list',workSpace:['personal'],goal:'匿名测试',context:''}
const row=(goalId,extra)=>({goalId,at:now,status:'completed',...base,...extra})

test('目标口径只用父任务验收，跨期对照剔除在途、取消和后台自检，介入后完成不计自主恢复',()=>{
  const parentGoal=digest('plan:one')
  const report=growth([
    row('old',{at:now-day*9,status:'failed'}),
    row('parent',{tool:'plan',operation:'start',taskId:'plan:one'}),
    row('child1',{parentGoal,status:'failed'}),
    row('child2',{parentGoal,attempts:2}),
    row('manual',{replanned:true,intervention:true}),
    row('unsure',{status:'unverified'}),
    row('internal',{autonomous:true}),row('diagnostic',{diagnostic:true}),
    row('pending',{status:'pending'}),row('cancel',{status:'cancelled'}),
    row('orphan',{parentGoal:'orphaned'})
  ],{},now)
  assert.equal(report.excluded,2)
  assert.equal(report.recent.total,3)
  assert.equal(report.recent.completed,2)
  assert.equal(report.recent.meanSteps,1.6667)
  assert.equal(report.recent.meanAttempts,2)
  assert.equal(report.recent.recoveryRate,0.5)
  assert.equal(report.previous.completionRate,0)
  assert.equal(report.delta.completionRate,0.6667)
  assert.equal(report.delta.meanSuccessSteps,null)
  assert.equal(growth([],{},now).closed.recoveryRate,null)
})
test('读路径按整体验收学习，区分同一来源的空结果、失败和账号，禁止推导写操作和并行因果',()=>{
  const from=row('one',{resultCount:0})
  const web=row('one',{tool:'web',operation:'web.search'})
  const rows=[from,web,row('parallel',{parallel:true,resultCount:0}),{...web,goalId:'parallel'},
    {...from,goalId:'write'},{...web,goalId:'write',effect:true}]
  const guide=transitionIndex(executions(rows),now)
  assert.equal(guide(from)[0].verified,1)
  assert.equal(guide(from)[0].total,1)
  assert.deepEqual(guide({...from,resultCount:1}),[])
  assert.deepEqual(guide({...from,workSpace:['alpha']}),[])
  assert.deepEqual(guide({...from,status:'failed',error:'scope'}),[])
  assert.equal(transitionIndex(executions(rows,{one:'wrong'}),now)(from)[0].verified,0)
})
test('跨唤醒恢复路径依赖最终验收，失败原因不同不复用',()=>{
  const parentGoal=digest('plan:two')
  const root=row('two',{tool:'plan',operation:'start',taskId:'plan:two'})
  const from=row('scan',{parentGoal,status:'failed',error:'unavailable'})
  const to=row('retry',{parentGoal,tool:'web',operation:'web.search'})
  const guide=transitionIndex(executions([root,from,to]),now)
  assert.equal(guide(from)[0].verified,1)
  assert.deepEqual(guide({...from,error:'auth'}),[])
  assert.deepEqual(transitionIndex(executions([{...root,status:'pending'},from,to]),now)(from),[])
})
test('读取故障恢复后跨进程优先使用有效实现，负反馈能撤回推荐，经验不含原文',async()=>{
  const root=process.env.HER_HOME+'/'+randomUUID()
  const file=root+'/private/runtime.json',reviewsFile=root+'/private/runtime-reviews.json'
  const clients={folo:async args=>{
    if(args[0]==='timeline')return {entries:[{entries:{id:'101',title:'不存的标题'}}]}
    if(args[1]==='get')return {entries:{id:'101',description:'缺失正文'}}
    return {content:'不存的正文'}
  }}
  async function trial(key){
    const agent=agentRuntime({file,reviewsFile})
    const run=taskHub({memory:{agent},clients}).turn({key})
    const first=await run(base)
    const second=await run({...base,operation:'entries.get',target:first.data.items[0].ref})
    return {advice:first.meta.runtime.routes,attempts:second.meta.attempts,id:run.runtime.goalId}
  }
  const cold=await trial('a')
  assert.deepEqual(cold.attempts,['folo.get','folo.read'])
  const warm=await trial('b')
  assert.deepEqual(warm.attempts,['folo.read'])
  assert.equal(warm.advice[0].verified,1)
  const {growth:g}=await listTasks(['--stats'],root)
  assert.equal(g.closed.meanSteps,2)
  assert.equal(g.closed.meanAttempts,2.5)
  assert.equal(g.closed.recovered,1)
  assert.equal(g.advice.matched.total,1)
  assert.doesNotMatch(readFileSync(file,'utf8'),/不存的|匿名测试|缺失正文/)
  for(const {id} of [cold,warm])await listTasks([id,'--review','wrong'],root)
  const after=await trial('c')
  assert.equal(after.advice[0].verified,0)
  assert.equal(after.attempts[0],'folo.get')
})
test('询问成长只读取聚合指标，不会提升自己的成功率',async()=>{
  const agent=agentRuntime()
  const run=taskHub({memory:{agent}}).turn({})
  const value=await run({tool:'observe',scope:'growth',goal:'查成长',context:''})
  assert.equal(value.data.growth.closed.total,0)
  assert.equal(agent.progress().closed.total,0)
})
test('长期目标由用户补充后恢复，不把这次完成算作自动恢复',()=>{
  const agent=agentRuntime(),session=agent.session('plan-run')
  session.run({...base,tool:'plan',operation:'start'}, {},()=>({taskId:'plan:one',runId:'plan:one',pending:true}))
  agent.settle('plan','plan:one','pending','plan:one',now+day,true)
  agent.settle('plan','plan:one','completed','plan:one')
  const result=agent.progress().closed
  assert.equal(result.completed,1)
  assert.equal(result.assisted,1)
})
