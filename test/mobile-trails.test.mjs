import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {STATE_DIR} from '../src/infrastructure/config.mjs'
import {fingerprint,trail} from '../src/tools/mobile/trails.mjs'
const [a,b,c,x,y]=['你好','列表','详情','联系人','稍后'].map(fingerprint)
function lab(){
  const dir=mkdtempSync(join(STATE_DIR,'trails-'))
  let now=100
  return {open:(app='样例',goal='打开我的收藏')=>trail(dir,app,goal,()=>now),
    age:days=>now+=days*86400000,raw:()=>readFileSync(join(dir,'navigation-trails.json'),'utf8')}
}
test('跨应用与目标隔离，只有验收完成的实际跳转能组成连续路径',()=>{
  const t=lab()
  for(const success of [false,true]){
    const run=t.open()
    run.choose(a,x);run.see(b);run.choose(b,y);run.see(c)
    assert.deepEqual(t.open().edges,[])
    run.finish(success)
  }
  assert.deepEqual(t.open().edges,[{from:a,via:x,to:b},{from:b,via:y,to:c}])
  assert.deepEqual(t.open('另一个应用').edges,[])
  assert.deepEqual(t.open('样例','阅读').edges,[])
  assert.doesNotMatch(t.raw(),/样例|打开|你好|列表|联系人|详情/)
  t.age(91)
  assert.deepEqual(t.open().edges,[])
})
test('不强化跳过的动作、环路与未发生跳转的页面，出错淘汰对应边',()=>{
  const t=lab()
  const r=t.open()
  r.choose(a,x);r.see(b);r.choose(b,y);r.see(a)
  r.choose(b,x);r.see(c,true);r.choose(c,x);r.see(c);r.finish(true)
  assert.deepEqual(t.open().edges,[])
  const ok=t.open()
  ok.choose(a,x);ok.see(b);ok.choose(b,y);ok.see(c);ok.finish(true)
  const miss=t.open()
  miss.report(a,false);miss.finish(false)
  assert.deepEqual(t.open().edges,[{from:b,via:y,to:c}])
})
test('页面变化后本次重新定位并验收，旧路线失效，新路线可复用',()=>{
  const t=lab()
  const cold=t.open()
  cold.choose(a,x);cold.see(b);cold.finish(true)
  const recovery=t.open()
  recovery.report(a,false)
  recovery.choose(a,y);recovery.see(c);recovery.finish(true)
  assert.deepEqual(t.open().edges,[{from:a,via:y,to:c}])
})

test('未配置专用适配器的应用能学习两跳，同一任务不重复记回执，写任务不回放',async t=>{
  const {mobileRuntime}=await import('../src/tools/mobile/runtime.mjs')
  const {EventEmitter}=await import('node:events')
  const events=[]
  let routeIndex=null
  const r=mobileRuntime(mkdtempSync(join(STATE_DIR,'mock-trails-')),{metric:k=>events.push(k),spawn:()=>{
    const child=Object.assign(new EventEmitter(),{connected:true,kill(){},send({op,payload}){
      if(op==='init' && payload.routeGoals)queueMicrotask(()=>child.emit('message',{routeIndex}))
      if(op==='step')queueMicrotask(()=>child.emit('message',{result:payload.action}))
    }})
    return child
  }})
  t.after(()=>r.cancel())
  const task={app:'新应用',goal:'查看最近的剪辑',objective:true,readOnly:true,semantic:{permission:{}}}
  const run=r.start(task)
  assert.deepEqual(run.trail,[])
  const tap={op:'tap',id:0}
  await r.next({id:run.id,trail:{from:a,handles:[x]},action:tap})
  await r.next({id:run.id,trail:{from:b,handles:[y]},action:tap})
  await r.next({id:run.id,trail:{from:c},action:{op:'done'}})
  r.verified(run.id)
  const history=()=>[{runId:run.id,state:'verified',goal:task.goal,app:task.app}]
  const declined=r.start(task,history)
  assert.ok(r.navigationReady(declined.id))
  await r.navigationReady(declined.id)
  assert.deepEqual(declined.trail,[])
  routeIndex=0
  const warm=r.start({...task,goal:'刚剪的片子我想看一眼'},history)
  assert.deepEqual(warm.trail,[])
  await r.navigationReady(warm.id)
  assert.deepEqual(warm.trail,[{from:a,to:b,via:x},{from:b,to:c,via:y}])
  const results=[a,b,a,c].map(from=>({from,ok:true,ms:60}))
  await r.next({id:warm.id,trail:{from:c,results},action:{op:'done'}})
  assert.ok(!events.includes('deviceHit'))
  r.verified(warm.id)
  assert.equal(events.filter(k=>k==='deviceHit').length,2)
  for(const override of [{readOnly:false},{baseline:true},{resume:true}]){
    assert.equal(r.start({...task,...override}).trail,undefined)
  }
})

test('页面换布局只给唯一可点入口提示，拒绝旧编号、重复项和已偏航的入口',async()=>{
  const {recovery}=await import('../src/tools/mobile/trails.mjs')
  const edges=[{from:a,via:x,to:b},{from:b,via:y,to:c}]
  const nodes=[{ops:['tap']},{ops:[]},{ops:['tap']}]
  assert.deepEqual(recovery(edges,{handles:[y,a,x]},nodes),{diverged:false,visible:[2,0]})
  assert.equal(recovery(edges,{handles:[x,y,x]},nodes),undefined)
  assert.deepEqual(recovery(edges,{handles:[x,a,y],results:[{from:a,ok:false}]},nodes),{diverged:true,visible:[2]})
})
test('相同发言允许拒绝，规划模型可以选另一条等价路线但不能自行生成路线',async()=>{
  const {planner}=await import('../src/tools/mobile/planner.mjs')
  const file=join(mkdtempSync(join(STATE_DIR,'plan-')),'audit')
  const task={app:'样例',readOnly:true,goal:'去刚才那里',routeGoals:[{example:'去刚才那里'},{example:'我的书单'}]}
  for(const routeIndex of [null,-1,0,1,2,'0']){
    const p=planner(async(_,data)=>{
      assert.deepEqual(data.routeGoals,task.routeGoals)
      return {routeIndex}
    },task,file)
    assert.equal(await p.selection,[0,1].includes(routeIndex)?routeIndex:null)
  }
})
test('新查询可由规划器选择重开卡住的独立页，不影响续办、写入或正常页面',async t=>{
  const {mobileRuntime}=await import('../src/tools/mobile/runtime.mjs')
  const {EventEmitter}=await import('node:events')
  let routeIndex=0
  const runtime=mobileRuntime(mkdtempSync(join(STATE_DIR,'mock-fresh-')),{spawn:()=>{
    const child=Object.assign(new EventEmitter(),{connected:true,kill(){},send({op,payload}){
      if(op==='init' && payload.routeGoals)queueMicrotask(()=>child.emit('message',{routeIndex}))
    }})
    return child
  }})
  t.after(()=>runtime.cancel())
  const task={app:'示例',objective:true,goal:'搜索演示',query:'演示',semantic:{permission:{}},readOnly:true}
  async function check(extra={},state='receipt'){
    const c=runtime.start({...task,...extra},()=>[{app:task.app,state,resumable:true,endedAt:Date.now(),learning:{causes:['loop']}}])
    await runtime.navigationReady(c.id)
    return c.freshEntry
  }
  assert.equal(await check(),true)
  for(const x of [{resume:true},{previous:{}},{readOnly:false},{diagnostic:true}])assert.equal(await check(x),undefined)
  assert.equal(await check({},'verified'),undefined)
  const browse={app:task.app,resumable:true,endedAt:Date.now(),state:'verified',search:false}
  const reroute=runtime.start(task,()=>[browse])
  await runtime.navigationReady(reroute.id)
  assert.equal(reroute.freshEntry,true)
  routeIndex=null
  assert.equal(await check(),undefined)
})
test('复用搜索入口仅到输入前，跨搜索词不保存正文，浏览任务隔离',async t=>{
  const {mobileRuntime}=await import('../src/tools/mobile/runtime.mjs')
  const {EventEmitter}=await import('node:events')
  const dir=mkdtempSync(join(STATE_DIR,'prefix-'))
  let offered
  const runtime=mobileRuntime(dir,{spawn:()=>{
    const child=Object.assign(new EventEmitter(),{connected:true,kill(){},send({op,payload}){
      if(op==='init' && payload.routeGoals){
        offered=payload.routeGoals
        queueMicrotask(()=>child.emit('message',{routeIndex:0}))
      }
      if(op==='step')queueMicrotask(()=>child.emit('message',{result:payload.action}))
    }})
    return child
  }})
  t.after(()=>runtime.cancel())
  const task={app:'示例',objective:true,goal:'搜索私人词',query:'私人词',semantic:{permission:{}},readOnly:true}
  const {id}=runtime.start(task)
  const act=(from,via,op,label)=>runtime.next({id,trail:{from,handles:[via]},nodes:[{label}],action:{op,id:0}})
  await act(a,x,'tap','搜索入口')
  await act(b,y,'type','私人词')
  await act(c,y,'tap','详情')
  await act(a,x,'done','目标')
  runtime.verified(id)
  const next=runtime.start({...task,query:'新词',goal:'搜新词'})
  await runtime.navigationReady(next.id)
  assert.deepEqual(next.trail,[{from:a,via:x,to:b}])
  assert.doesNotMatch(JSON.stringify(offered),/私人词|详情/)
  assert.deepEqual(runtime.start({...task,query:undefined}).trail,[])
})

test('手机走完前半段后模型又返回原页，整段回路都不应强化',()=>{
  const t=lab(),seed=t.open()
  seed.choose(a,x);seed.see(b);seed.finish(true)
  const run=t.open()
  run.report(a,true)
  run.choose(b,y);run.see(a)
  assert.deepEqual(run.drain(),{cycles:1,revoked:1})
  assert.deepEqual(run.drain(),{cycles:0,revoked:0})
  run.choose(a,y);run.see(c);run.finish(true)
  assert.deepEqual(t.open().edges,[{from:a,via:y,to:c}])
})

test('跨次积累的旧回路即便有分叉也不能自动回放，保留无关分支',()=>{
  const t=lab()
  for(const [from,via,to] of [[a,x,b],[b,y,a],[a,y,c],[c,x,fingerprint("end")]]){
    const run=t.open()
    run.choose(from,via);run.see(to);run.finish(true)
  }
  assert.deepEqual(t.open().edges,[{from:c,via:x,to:fingerprint("end")}])
})
