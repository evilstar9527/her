import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {STATE_DIR} from '../src/infrastructure/config.mjs'
import {planner} from '../src/tools/mobile/planner.mjs'
import {screens} from '../src/tools/mobile/screen.mjs'

const file=()=>join(mkdtempSync(join(STATE_DIR,'planner-')),'outcomes')
const task={app:'示例',objective:true,goal:'私人目标',semantic:{permission:{checkout:true}}}
const frame=()=>({nodes:[{id:0,label:'详情',ops:['tap']}],allowed:[['tap',0]],history:[]})
test('任务方案由验收反馈修订，持久化仅包含类型，不保留页面与建议',async()=>{
  const f=file()
  const plan=planner(async(_,data)=>data.proposal?
    {verdict:'replan',evidence:[0],strategy:'私人方案',cause:'prerequisite'}:{criteria:['目标']},task,f)
  const input=frame()
  await plan.prepare(input)
  assert.deepEqual(input.plan.criteria,['目标'])
  assert.equal((await plan.evaluate(input,{op:'checkout',id:0})).op,'wait')
  await plan.prepare(input)
  assert.equal(input.plan.strategy,'私人方案')
  assert.equal(input.plan.revision,1)
  plan.finish(false)
  assert.doesNotMatch(readFileSync(f,'utf8'),/私人|详情|目标/)
  const fresh=planner(async()=>({}),task,f)
  await fresh.prepare(input)
  assert.deepEqual(input.plan.prior,['prerequisite'])
})
test('验收器不能自行创建动作，不能用旧页编号放行',async()=>{
  for(const verdict of [{verdict:'proceed',evidence:[99]},{op:'checkout',id:0},null]){
    const p=planner(async(_,d)=>{if(!d.proposal)return {};if(!verdict)throw Error();return verdict},task,file())
    const f=frame()
    await p.prepare(f)
    assert.equal((await p.evaluate(f,{op:'cart',id:0})).op,'wait')
  }
})
test('验收器根据当前页阻碍否决动作，向原调用方返回可解释的原因',async()=>{
  const strategy=planner(async(_,d)=>d.proposal?{verdict:'pause',reason:'没有满足前置条件',evidence:[0]}:{},task,file())
  const s=screens(async()=>({op:'checkout',id:1}))
  const cmd=s.start({...task,strategy})
  const out=await s.next({...cmd,step:0,nodes:[{label:'门槛',ops:[]},{label:'去结算',ops:['checkout']}]})
  assert.equal(out.op,'stop')
  assert.match(out.summary,/前置条件/)
  s.cancel()
})
