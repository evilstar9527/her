import '../scripts/test-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {screens} from '../src/tools/mobile/screen.mjs'
import {reviewNavigation} from '../src/tools/mobile/navigation.mjs'

const button=(label,flags={})=>({label,ops:['tap'],...flags})
function setup(t,decide,review){
  const s=screens(decide,Date.now,undefined,undefined,undefined,undefined,review)
  t.after(()=>s.cancel())
  const {id}=s.start({app:'测试',goal:'查看商品',readOnly:true,objective:true,semantic:{permission:{}}})
  let step=0
  return {s,id,next:nodes=>s.next({id,step:step++,nodes})}
}

test('ordinary controls require a current goal and page review, even after moving',async t=>{
  const seen=[]
  const {next}=setup(t,(_,d)=>({op:'tap',id:d.nodes.find(n=>n.label==='月光集市').id}),
    (prompt,data)=>{
      assert.match(prompt,/JSON/)
      seen.push([data.goal,data.id,data.page.length])
      return {id:data.id,effect:'navigate'}
    })
  const nodes=[button('月光集市'),button('蓝色大厅')]
  assert.deepEqual(await next(nodes),{op:'tap',id:0,effect:'navigate'})
  assert.deepEqual(await next(nodes.reverse()),{op:'tap',id:1,effect:'navigate'})
  assert.deepEqual(seen,[['查看商品',0,2],['查看商品',1,2]])
})
test('risk and disabled states cannot be authorized by a model proposal',async t=>{
  for(const node of [button('提交订单'),button('立即支付'),button('发送'),button('授权'),
      button('go',{enabled:false}),button('go',{checkable:true}),button('go',{sensitive:true})]){
    let calls=0
    const {next}=setup(t,()=>({op:'tap',id:0}),()=>{calls++;return {id:0,effect:'navigate'}})
    assert.ok(['wait','stop'].includes((await next([node])).op),node.label)
    assert.equal(calls,0)
  }
})
test('ambiguous effects, wrong target and extra actions never become clicks',async()=>{
  for(const answer of [null,{effect:'navigate',id:1},{effect:'write',id:0},
      {effect:'unknown',id:0},{effect:'navigate',id:0,op:'send'}]){
    assert.equal(await reviewNavigation(()=>answer,{id:0,view:[],history:[]}),false)
  }
})
test('review rejection suppresses that control and leaves other navigation intact',async t=>{
  const {next}=setup(t,(_,d)=>({op:'tap',id:d.allowed[0][1]}),
    (_,d)=>({id:d.id,effect:d.id?'navigate':'write'}))
  const nodes=[button('执行'),button('详情页')]
  assert.equal((await next(nodes)).op,'wait')
  assert.deepEqual(await next(nodes),{op:'tap',id:1,effect:'navigate'})
})
test('cancelled reviews cannot release actions',async t=>{
  const {s,id,next}=setup(t,()=>({op:'tap',id:0}),()=>{
    s.cancel(id)
    return {id:0,effect:'navigate'}
  })
  assert.equal((await next([button('入口')])).op,'stop')
})
test('a provider outage cannot authorize or consume an action',async t=>{
  let attempt=0
  const {next}=setup(t,()=>({op:'tap',id:0}),()=>{
    if(!attempt++) throw Error('unavailable')
    return {id:0,effect:'navigate'}
  })
  const nodes=[button('查看商品')]
  assert.deepEqual(await next(nodes),{op:'wait',inferenceUnavailable:true})
  assert.deepEqual(await next(nodes),{op:'tap',id:0,effect:'navigate'})
})
test('image review needs a current boundary and cannot see the control tree',async()=>{
  let request
  const decide=(_,data,image)=>{request={data,image};return {id:0,effect:'navigate'}}
  const input={goal:'查看商品',id:0,op:'tap',image:'frame',view:[button('private')]}
  assert.equal(await reviewNavigation(decide,input),false)
  assert.equal(request,undefined)
  const box=[10,20,30,40]
  assert.equal(await reviewNavigation(decide,{...input,layout:{positions:[[0,...box]]}}),true)
  assert.deepEqual(request,{image:'frame',data:{goal:input.goal,id:0,op:'tap',box}})
})
