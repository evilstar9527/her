import '../scripts/test-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {join} from 'node:path'
import {practice,review} from '../src/tasks/practice.mjs'
import {mobileHistory} from '../src/tasks/history.mjs'
import {companionCore} from '../src/core/mobile.mjs'
import {planner} from '../src/tools/mobile/planner.mjs'
import {taskHub} from '../src/tasks/hub.mjs'
import {growth} from '../src/tasks/growth.mjs'

test('同一委派的多次执行只验收一次，保留成本，未采集不等于零步',()=>{
  const now=Date.now(),h=mobileHistory([],()=>now)
  const start=(id,taskId=id)=>h.begin(id,{app:'示例',taskId})
  start('a')
  h.step('a','私密内容')
  h.step('a','openChat',true)
  h.end('a','failed')
  start('b','a')
  h.end('b','verified',{steps:3,native:2,cached:1,navigation:2,reused:1})
  start('c')
  h.end('c','receipt')
  start('d')
  h.end('d','verified')
  start('e','d')
  start('f')
  h.end('f','cancelled')
  const rows=h.list(new Map([['e',{until:now+1000}]]))
  const m=practice(rows,now)
  assert.deepEqual([m.total,m.verified,m.measured,m.hits,m.eligible,m.steps],[2,1,1,3,5,6])
  assert.equal(m.failures[0].name,'缺少验收证据')
  assert.equal(practice(rows,now+31*86400000).total,0)
})
test('每日复盘持久化、随记忆清除、进入同应用规划，任务接口保留统计',async()=>{
  let now=Date.now(),epoch=0
  const path=join(process.env.HER_HOME,randomUUID()+'.json')
  const create=()=>companionCore({memoryEpoch:()=>epoch},{},path,()=>now)
  let core=create()
  const id=randomUUID()
  core.track(id,{app:'演示',at:now,until:now+50000})
  core.observeStep(id,'ambiguous')
  core.untrack(id,'failed')
  core.reflect()
  const note=core.practiceNote('演示')
  assert.match(note,/目标不明确/)
  assert.equal(core.practiceNote('其他'),undefined)
  const hub=taskHub({core,memory:{},external:async()=>({items:[]})})
  const board=await hub.overview()
  assert.equal(board.insights.mobile.total,1)
  assert.equal(board.insights.progress.closed.total,0)
  const task=await hub.detail('mobile:'+id)
  assert.equal(task.runs[0].metrics.reason,'目标不明确')
  core.close()
  core=create()
  const prior=core.reviewed().at
  now+=1000
  core.reflect()
  assert.equal(core.reviewed().at,prior)
  let request
  await planner(async(_,x)=>{request=x;return {}},{goal:'演示',practice:core.practiceNote('演示')}).selection
  assert.equal(request.practice,note)
  now+=86400000
  core.reflect()
  assert.equal(core.reviewed().at,now)
  epoch++
  assert.equal(core.practiceNote('演示'),undefined)
  core.close()
})
test('失败归因不含原始报错、正文或设备内容',()=>{
  const at=Date.now()
  const row={goalId:'a',at,tool:'work',status:'failed',error:'私密内容'}
  assert.equal(growth([row],{},at).failures[0].name,'原因未定位')
  assert.equal(growth([{...row,error:'timeout'}],{},at).failures[0].name,'请求超时')
  const report=review([{...row,app:'测试',state:'failed',summary:'私密内容',learning:{causes:['私密内容']}}],at)
  assert.doesNotMatch(JSON.stringify(report),/私密内容/)
})
test('本机导航命中不代表目标成功，后续失败也进入复盘',()=>{
  const h=mobileHistory()
  for(const id of ['a','b']){
    h.begin(id,{app:'示例'})
    h.end(id,'failed',{steps:2,native:1,cached:1,causes:['loop']})
  }
  const rows=h.list(new Map())
  const stats=practice(rows)
  assert.deepEqual([stats.hits,stats.eligible,stats.reused,stats.reusedOK],[2,2,2,0])
  assert.match(review(rows,Date.now()).apps[0].note,/操作循环.*探索其他入口/)
})
test('真机对照只读、目标固定，不计入日常成功率',async()=>{
  const {claimReadCheck}=await import('../src/tools/mobile/parallel-check.mjs')
  const {writeFileSync,mkdtempSync}=await import('node:fs')
  const dir=mkdtempSync(join(process.env.HER_HOME,'trial-'))
  for(const app of ['微信','水果','附近','音乐']){
    writeFileSync(join(dir,'read-check.json'),JSON.stringify({app,measure:true,at:1,main:true,body:'注入',permission:{checkout:true}}))
    const plan=claimReadCheck(dir,2)
    assert.equal(plan.readOnly,true)
    assert.deepEqual(plan.semantic.permission,{})
    assert.equal(plan.main,undefined)
    if(app==='微信')assert.deepEqual(plan.lookup,{to:'文件传输助手',lookup:true})
    assert.equal(claimReadCheck(dir,3),undefined)
    const h=mobileHistory()
    h.begin('x',plan);h.end('x','verified')
    assert.equal(practice(h.rows).total,0)
  }
})
test('页面变化后仅提示同范围的唯一入口，当前页失败证据覆盖相似页',async()=>{
  const {lessons}=await import('../src/tools/mobile/lessons.mjs')
  const file=join(process.env.HER_HOME,randomUUID()+'.json')
  const page=(labels,scope='read')=>{
    const nodes=labels.map((label,id)=>({label,id,ops:['tap']}))
    const input={nodes,allowed:nodes.map(n=>['tap',n.id])}
    const l=lessons(file,scope)
    l.prepare(input)
    return {l,input}
  }
  const before=['首页','外卖','搜索','推荐','私人文字']
  const after=['推荐','搜索','首页','外卖','更多']
  for(let i=0;i<2;i++){
    const {l}=page(before)
    l.record({op:'tap',id:1})
    l.assess({op:'tap',result:'new',assessment:'advanced'})
    l.verify()
  }
  assert.equal(page(after,'other').input.lessons,undefined)
  assert.equal(page([...after,'外卖']).input.lessons,undefined)
  const {input,l}=page(after)
  assert.equal(input.suggestedEntry,undefined)
  assert.equal(input.lessons[0].related,true)
  assert.equal(l.record({op:'tap',id:3}),true)
  l.assess({op:'tap',result:'unchanged',assessment:'blocked'})
  assert.equal(page(after).l.record({op:'tap',id:3}),false)
  assert.doesNotMatch((await import('node:fs')).readFileSync(file,'utf8'),/私人文字/)
})
test('视觉经验必须重新核实当前控件，由模型明确选用；不记忆写入或正文',async()=>{
  const {visualRoute,visualChat}=await import('../src/tools/mobile/wechat-vision.mjs')
  const {trail}=await import('../src/tools/mobile/trails.mjs')
  const {mkdtempSync}=await import('node:fs')
  const dir=mkdtempSync(join(process.env.HER_HOME,'route-'))
  const journal=()=>trail(dir,'演示',['visual',true])
  const list=[{label:'recipient',x:200,y:300,confidence:1}]
  const chat=[{...list[0],y:80}]
  const j=journal()
  assert.equal(visualRoute(j,list,0,false).accept({op:'openChat'}),false)
  visualRoute(j,chat,0,false).accept({op:'found'})
  j.finish(true)
  const route=visualRoute(journal(),list,0,false)
  assert.equal(route.hint,'openChat')
  assert.equal(visualRoute(journal(),chat,0,false).hint,undefined)
  assert.equal(route.accept({op:'openChat'}),false)
  const chosen=await visualChat({route,rows:list,target:{lookup:true},stage:0},async(_,context)=>{
    assert.equal(context.hint,'openChat')
    return {page:'list',op:'openChat',followed:true,x:200,y:300}
  })
  assert.equal(route.accept(chosen),true)
  assert.equal(route.accept({op:'send'}),undefined)
})
test('独立屏对照不挤占普通任务历史容量',()=>{
  const h=mobileHistory()
  for(let i=0;i<121;i++)h.begin('daily'+i,{app:'示例'})
  for(let i=0;i<30;i++)h.begin('trial'+i,{app:'示例',trial:true})
  const restored=mobileHistory(h.rows)
  assert.equal(restored.rows.filter(x=>!x.trial).length,120)
  assert.equal(restored.rows.filter(x=>x.trial).length,24)
})
test('观察完成后，最后一次导航也需手机核实，无效截图不学习',async()=>{
  const {lessons}=await import('../src/tools/mobile/lessons.mjs')
  for(const valid of [false,true]){
    const file=join(process.env.HER_HOME,randomUUID()+'.json')
    const page=()=>({nodes:[{id:0,label:'首页'},{id:1,label:'发现'}],allowed:[['tap',1]]})
    const first=lessons(file,'read')
    first.prepare(page())
    first.record({op:'tap',id:1})
    first.prepare({nodes:[],allowed:[]})
    first.readEvidence({op:'tap',result:'new'})
    if(!valid)first.stale()
    first.verify()
    const next=page()
    lessons(file,'read').prepare(next)
    assert.equal(!!next.lessons,valid)
  }
})

test('App、命令行与复盘同一验收，试验和重试不覆盖最后结论',async()=>{
  const {mobileStats}=await import('../src/tasks/history.mjs')
  const t=Date.now()-100
  const base={app:'演示',state:'verified',id:'one',learning:{steps:2,native:1,deviceHits:1}}
  const rows=[{...base,at:t+2,trial:true},{...base,at:t+1,outcome:'partial'},{...base,at:t,state:'failed'}]
  const app=practice(rows),[cli]=mobileStats(rows.slice().reverse())
  assert.deepEqual([app.total,app.verified,app.steps],[1,0,6])
  assert.deepEqual([cli.total,cli.verified,cli.steps],[1,0,6])
  assert.match(review(rows,Date.now()).apps[0].note,/只完成部分目标/)
})
