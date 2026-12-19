import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync,mkdirSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {STATE_DIR} from '../src/infrastructure/config.mjs'
import {planner} from '../src/tools/mobile/planner.mjs'
import {lessons} from '../src/tools/mobile/lessons.mjs'
import {routes} from '../src/tools/mobile/routes.mjs'
import {screens} from '../src/tools/mobile/screen.mjs'
import {projectFrame,scene} from '../src/tools/mobile/frame.mjs'
import {listTasks} from '../src/tasks/list.mjs'
const folder=()=>mkdtempSync(join(STATE_DIR,'learn-'))
const nodes=(...labels)=>labels.map((label,id)=>({id,label,ops:['tap'],navigation:true,box:[0,id*10,30,id*10+9]}))
const frame=(...labels)=>({nodes:nodes(...labels),allowed:labels.map((_,i)=>['tap',i])})

test('整条执行链仅在真回执后积累，换序后用当前编号，动态内容不进经验',async()=>{
  const dir=folder(),file=join(dir,'audit')
  async function run(verify,reverse=false){
    const task={app:'阅读',goal:'私人目标',readOnly:true,objective:true,semantic:{permission:{}}}
    const strategy=planner(async(_,x)=>x.proposal?{verdict:'proceed',evidence:[0]}:{},task,file)
    const inputs=[]
    const s=screens(async(_,data)=>{
      inputs.push(data)
      const n=data.nodes.find(x=>x.label==='书架')
      return n?{op:'tap',id:n.id}:{op:'done',id:0,progress:'advanced',evidence:0,summary:'看到了'}
    },Date.now,routes(join(dir,'routes')))
    const p=s.start({...task,strategy})
    const first=reverse?nodes('书架','首页','私人书名'):nodes('首页','书架','私人书名')
    const a=await s.next({...p,step:0,nodes:first})
    assert.equal(a.id,reverse?0:1)
    const report=strategy.report()
    const b=await s.next({...p,step:1,nodes:nodes('目录','私人书名')})
    assert.equal(b.op,'done')
    if(verify && s.verified(p.id))strategy.finish(true)
    s.cancel()
    return {input:inputs[0],report}
  }
  await run(false)
  assert.equal((await run(true)).input.lessons,undefined)
  assert.equal((await run(true)).report.reused,true)
  const {input}=await run(true,true)
  assert.equal(input.suggestedEntry,0)
  assert.equal(input.lessons[0].wins,2)
  assert.doesNotMatch(readFileSync(file+'.lessons','utf8'),/私人|目标|书名|box|goal|summary/)
})

test('受阻后撤回快捷建议，替代入口通过验收后在同类页面复用',()=>{
  const file=join(folder(),'memory')
  let at=1000
  const start=()=>lessons(file,'read',()=>at)
  const page=()=>frame('首页','发现','搜索入口')
  for(let i=0;i<2;i++){
    const l=start()
    l.prepare(page())
    l.record({op:'tap',id:1})
    l.assess({op:'tap',assessment:'advanced',result:'new'})
    l.verify()
  }
  const l=start(),input=page()
  l.prepare(input)
  assert.equal(input.suggestedEntry,1)
  l.record({op:'tap',id:1})
  l.assess({op:'tap',assessment:'blocked',result:'unchanged'},'loop')
  l.prepare(page())
  l.record({op:'tap',id:2})
  l.assess({op:'tap',assessment:'advanced',result:'new'})
  l.verify()
  const next={...page(),suggestedEntry:1,routes:[{id:1},{id:2}]}
  start().prepare(next)
  assert.equal(next.suggestedEntry,undefined)
  assert.deepEqual(next.routes,[{id:2}])
  assert.equal(next.lessons.find(x=>x.id===1).last,'loop')
  assert.equal(next.lessons.find(x=>x.id===2).wins,1)
  for(const f of [frame('发现','发现','首页'),{...page(),layout:{truncated:true}},frame('发现','消息')]){
    start().prepare(f)
    assert.equal(f.lessons,undefined)
  }
  const other=page()
  lessons(file,'write',()=>at).prepare(other)
  assert.equal(other.lessons,undefined)
  at+=61*86400000
  start().prepare(other)
  assert.equal(other.lessons,undefined)
})

test('控件组和页面变化按当前帧映射，忽略位置重排及重复标签',()=>{
  const track=scene()
  track(nodes('甲','乙','丙'),{positions:[[0,1,1,2,3,0],[1,1,3,2,5,0],[2,1,5,2,7,1]]})
  const layout={positions:[[0,1,1,2,3,0,'selected'],[1,1,3,2,5,0],[2,1,5,2,7,1]]}
  const input=frame('乙','甲','丁')
  track(input.nodes,layout)
  assert.deepEqual(projectFrame({...input,layout}).layout.groups,[[0,1]])
  assert.deepEqual(layout.changes,{added:[2],changed:[0],removed:1})
})

test('统计按逻辑任务计算，暂停、取消与旧记录不计失败',async()=>{
  const root=folder(),at=Date.now()-200000
  mkdirSync(join(root,'voice'))
  const learning={reused:1,replanned:true,steps:5,causes:['loop'],resumes:2}
  const history=['verified','receipt','running','stop-requested'].map((state,i)=>({app:'示例',state,at,runId:i,learning}))
  history.push({state:'verified',at,runId:4})
  writeFileSync(join(root,'voice/continuity.json'),JSON.stringify({history,pending:[{id:2,job:{paused:'locked',deadline:Date.now()+30000}}]}))
  const {mobile:[stats]}=await listTasks(['--stats'],root)
  assert.equal(stats.total,2)
  assert.equal(stats.recoveryRate,0.5)
  assert.equal(stats.withReuse,2)
  assert.equal(stats.causes.loop,2)
  assert.equal((await listTasks([],root)).items.find(r=>r.runId===2).state,'paused')
})

test('验收器提炼前置条件，缺乏当页证据或任意文本不能写入',async()=>{
  const file=join(folder(),'audit')
  const task={app:'测试',goal:'私人目标',semantic:{permission:{checkout:true}}}
  for(const [evidence,check] of [[[0],'minimum'],[[8],'identity'],[[0],'私人内容']]){
    const p=planner(async(_,d)=>d.proposal?
      {verdict:'replan',reason:'私人地址',strategy:'改方案',cause:'prerequisite',check,evidence}:{},task,file)
    const input={...frame('首页','店铺'),history:[]}
    await p.prepare(input)
    const out=await p.evaluate(input,{op:'checkout'})
    assert.equal(out.op,'wait')
  }
  const fresh=planner(async()=>({}),task,file)
  const next={...frame('店铺','首页'),suggestedEntry:0}
  await fresh.prepare(next)
  assert.deepEqual(next.checks,['minimum'])
  assert.equal(next.suggestedEntry,undefined)
  assert.doesNotMatch(readFileSync(file+'.lessons','utf8'),/私人|identity|改方案/)
})

test('导航经验在多次页面重排中只指向唯一可点的当前入口',()=>{
  const file=join(folder(),'repeat')
  const l=lessons(file,'scope')
  l.prepare(frame('首页','发现'))
  l.record({op:'tap',id:1})
  l.assess({op:'tap',assessment:'advanced',result:'new'})
  l.verify()
  const replay=lessons(file,'scope')
  for(let i=0;i<120;i++){
    const labels=Array.from({length:i%30},(_,j)=>'动态内容'+j)
    labels.splice(i%(labels.length+1),0,'首页')
    labels.splice((i*7)%(labels.length+1),0,'发现')
    if(i%3===0)labels.push('发现')
    const page=frame(...labels)
    if(i%5===0)page.allowed=page.allowed.filter(([,id])=>labels[id]!=='发现')
    replay.prepare(page)
    if(i%3===0 || i%5===0)assert.equal(page.lessons,undefined)
    else assert.equal(page.lessons[0].id,labels.indexOf('发现'))
  }
})

test('视觉回执失效时重新读取，旧截图不送模型也不作为成功证据',async()=>{
  for(const drift of [true,false]){
    const task={app:'示例',goal:'只读',readOnly:true,objective:true,semantic:{permission:{}}}
    let images=0
    const strategy=planner(async(_,data)=>data.proposal?{verdict:'proceed',evidence:[0]}:{},task,join(folder(),'audit'))
    const s=screens(async(_,data,image)=>{
      if(image){images++;return {op:'done',summary:'旧结果'}}
      return data.nodes.length?{op:'done',id:0,summary:'新结果'}:{op:'inspect'}
    },Date.now,routes(join(folder(),'routes')))
    const args={...s.start({...task,strategy}),visual:true}
    assert.equal((await s.next({...args,step:0,nodes:[]})).op,'inspect')
    const result=await s.next({...args,step:1,image:'/9j/2Q==',nodes:drift?nodes('已变化'):[]})
    assert.equal(result.op,drift?'wait':'done')
    assert.equal(images,drift?0:1)
    const fresh=await s.next({...args,step:2,skipped:!drift,nodes:nodes('新结果')})
    assert.equal(fresh.summary,'新结果')
    assert.equal(strategy.report().revision,1)
    assert.ok(s.verified(args.id))
    s.cancel()
  }
})
test('复用计数包括路径树，只统计与当前 ID 和名称匹配的实际动作',()=>{
  const p=planner(async()=>({}),{semantic:{permission:{}}},join(folder(),'audit'))
  const input={...frame('发现','首页'),routes:[{id:0,route:['发现']}]}
  p.record({op:'tap',id:0},input)
  assert.ok(p.report().reused)
  p.record({op:'tap',id:1},input)
  assert.ok(!p.report().reused)
  p.record({op:'tap',id:0},{...input,nodes:nodes('新入口')})
  assert.ok(!p.report().reused)
})

test('限定范围的目标不能只用默认列表中的相似内容验收',async()=>{
  for(const place of [null,0,1,2,3]){
    const p=planner(async(_,x)=>x.proposal?{verdict:'proceed',evidence:[0],destinationEvidence:place}:
      {destination:'音乐'},{readOnly:true,goal:'打开音乐收藏夹看一首曲目',semantic:{permission:{}}},join(folder(),'p'))
    const input={...frame('歌曲','音乐列表入口','音乐','默认收藏夹'),history:[]}
    input.nodes[2].ops=[]
    input.nodes[3].ops=[]
    await p.prepare(input)
    const out=await p.evaluate(input,{op:'done',id:0})
    assert.equal(out.op,place===2?'done':'wait')
  }
})

test('当前指定收藏夹优先于旧路径，不能用另一个选中标签证明已到达',async()=>{
  const p=planner(async(_,d)=>d.proposal?{verdict:'proceed',evidence:[0],destinationEvidence:1}:
    {destination:'音乐收藏夹'},{readOnly:true,goal:'查看音乐收藏夹',familiar:[{kind:'collection',name:'音乐'}]},join(folder(),'p'))
  const input={...frame('曲目','默认收藏夹','音乐列表入口'),history:[],suggestedEntry:1,
    familiar:[{kind:'collection',requested:true,id:2}],layout:{positions:[[1,0,0,30,10,1,'selected']]}}
  await p.prepare(input)
  assert.equal(input.plan.entry,2)
  assert.equal(input.suggestedEntry,undefined)
  assert.equal((await p.evaluate(input,{op:'done',id:0})).op,'wait')
  input.allowed=[]
  await p.prepare(input)
  assert.equal(input.plan.entry,undefined)
})

test('只读对照组不读取历史结果或写入验收经验',async()=>{
  const file=join(folder(),'audit')
  const saved=JSON.stringify({'[true,false,false,false]':['verified']})
  writeFileSync(file,saved)
  const p=planner(async()=>({}),{diagnostic:true,readOnly:true,goal:'阅读'},file)
  const input=frame('入口')
  await p.prepare(input)
  assert.deepEqual(input.plan.prior,[])
  p.finish(true)
  assert.equal(readFileSync(file,'utf8'),saved)
})

test('同一任务的手机本地复用与远端复用只算一次，选路本身不算命中',async()=>{
  const {mobileStats}=await import('../src/tasks/history.mjs')
  const rows=[{deviceHits:2},{deviceHits:1,reused:1},{transferred:true},{native:2}].map(learning=>({
    app:'示例',state:'verified',learning:{steps:3,causes:[],...learning}
  }))
  const [stats]=mobileStats(rows)
  assert.equal(stats.verifiedWithReuse,2)
  assert.equal(stats.reuseRate,0.5)
})

test('视觉经验以页面地标和已确认回执为准，不记录用户资料或未确认画面',()=>{
  const file=join(folder(),'lessons')
  const open=()=>lessons(file,'read')
  const page=()=>frame('首页','发现','私人标题')
  const use=open()
  use.prepare(page())
  use.readEvidence()
  use.stale()
  use.verify()
  const a=page()
  open().prepare(a)
  assert.equal(a.preferVision,undefined)
  use.prepare(page())
  use.readEvidence()
  use.verify()
  const b=frame('发现','变化的标题','首页')
  open().prepare(b)
  assert.equal(b.preferVision,true)
  const c=frame('发现','搜索')
  open().prepare(c)
  assert.equal(c.preferVision,undefined)
  assert.doesNotMatch(readFileSync(file,'utf8'),/私人|首页|发现/)
})

test('陌生只读页面先观察，传输过程中页面变化会放弃视觉判断',async()=>{
  let reads=0
  const screen=screens(async()=>{reads++;return {op:'done',summary:'错误的旧结果'}})
  const args={...screen.start({app:'示例',goal:'查询',readOnly:true,objective:true,visualRead:true,semantic:{permission:{}}}),visual:true}
  assert.equal((await screen.next({...args,nodes:nodes('首页','发现'),step:0})).op,'inspect')
  assert.equal((await screen.next({...args,nodes:nodes('首页','搜索'),step:1,image:'/9j/2Q=='})).op,'wait')
  assert.equal(reads,0)
  screen.cancel()
})

test('动态内容变化不应让两次自动看图挤掉正常决策',async()=>{
  const s=screens(async(_,input,image)=>image?{op:'observe'}:{op:'tap',id:0})
  const args={...s.start({app:'示例',goal:'查询',readOnly:true,objective:true,visualRead:true,semantic:{permission:{}}}),visual:true}
  const before=nodes('首页','内容甲')
  assert.equal((await s.next({...args,nodes:before,step:0})).op,'inspect')
  assert.equal((await s.next({...args,nodes:before,step:1,image:'/9j/2Q=='})).op,'wait')
  assert.equal((await s.next({...args,nodes:nodes('首页','内容乙'),step:2})).op,'tap')
  s.cancel()
})
test('绕回的入口不再作为复用建议或重复记分，保留当前可操作能力',async()=>{
  const p=planner(async()=>({}),{app:'示例',goal:'查看',readOnly:true},join(folder(),'review'))
  for(const key of ['here','related']){
    const input={...frame('首页','发现'),suggestedEntry:1,routes:[{id:1,route:['发现']}],
      experience:[{label:'发现'}],frequentNavigation:['发现'],journey:{[key]:[{op:'tap',id:1,result:'returned'}]}}
    await p.prepare(input)
    assert.equal(input.suggestedEntry,undefined)
    assert.deepEqual(input.routes,[])
    assert.deepEqual(input.experience,[])
    assert.deepEqual(input.frequentNavigation,[])
    assert.deepEqual(input.allowed,[['tap',0],['tap',1]])
    p.record({op:'tap',id:1},input)
    assert.equal(p.report().reused,false)
  }
})

test('已降权的收藏入口不会经具名目的地重新推荐',async()=>{
  const item={kind:'collection',name:'旅行',requested:true,id:1}
  const p=planner(async()=>({destination:'旅行'}),{app:'示例',goal:'查看旅行',readOnly:true,familiar:[item]},join(folder(),'review'))
  const input={...frame('首页','旅行'),familiar:[item],journey:{here:[{op:'tap',id:1,result:'returned'}]}}
  await p.prepare(input)
  assert.equal(input.plan.entry,undefined)
  input.journey.here=[]
  await p.prepare(input)
  assert.equal(input.plan.entry,1)
})
