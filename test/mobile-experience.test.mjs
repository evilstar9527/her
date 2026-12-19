import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {STATE_DIR} from '../src/infrastructure/config.mjs'
import {screens} from '../src/tools/mobile/screen.mjs'
import {routes} from '../src/tools/mobile/routes.mjs'
import {vScreen,readDisplay} from '../src/tools/mobile/vscreen.mjs'
import {quality} from '../src/infrastructure/observability/quality.mjs'
import {mobileRuntime} from '../src/tools/mobile/runtime.mjs'

const folder=()=>mkdtempSync(join(STATE_DIR,'replay-'))
const controls=(...labels)=>labels.map(label=>({label,ops:['tap']}))
const pages=[controls('推荐','阅读','首页'),controls('发现','书架'),controls('私人书名','目录')]
function session(file,goal='看看书架'){
  const events=[]
  const s=screens(async(_,input)=>{
    events.push('model')
    const target=input.nodes.find(n=>['阅读','书架'].includes(n.label))
    return target?{op:'tap',id:target.id}:{op:'done',id:0,summary:'看到了'}
  },Date.now,routes(file),()=>null,()=>events.push('replay'))
  const {id}=s.start({app:'测试阅读',goal})
  let step=0
  return {events,verify:()=>s.verified(id),next:nodes=>s.next({id,step:step++,nodes}),close:()=>s.cancel()}
}
async function run(file,verify=true){
  const s=session(file)
  for(const nodes of pages)await s.next(nodes)
  if(verify)assert.equal(s.verify(),true)
  s.close()
  return s.events
}

test('verified navigation reuses two transitions, realigns indexes, never persists content',async()=>{
  const file=join(folder(),'routes.json')
  await run(file,false)
  await run(file)
  assert.deepEqual(await run(file),['model','model','model'])
  const s=session(file)
  assert.equal((await s.next(controls('阅读','首页','推荐'))).id,0)
  assert.equal((await s.next(controls('书架','发现'))).id,0)
  assert.deepEqual(s.events,['replay','replay'])
  s.close()
  assert.doesNotMatch(readFileSync(file,'utf8'),/私人书名|看看书架|测试阅读/)
})
test('changed successor retires a cached branch, no replay on ambiguous or different goals',async()=>{
  const file=join(folder(),'routes.json')
  await run(file);await run(file)
  for(const [goal,nodes] of [['看看书城',pages[0]],['不要打开书架',pages[0]],['看看书架',controls('首页','阅读','推荐','阅读')]]){
    const s=session(file,goal)
    await s.next(nodes)
    assert.deepEqual(s.events,['model'])
    s.close()
  }
  const s=session(file)
  await s.next(pages[0])
  await s.next(controls('首页','书架'))
  assert.deepEqual(s.events,['replay','model'])
  s.close()
  assert.equal((await run(file))[0],'model')
})
test('a real worker emits timing without page data in voice metrics',async t=>{
  const dir=folder(),metrics=quality(dir,'mobile-steps.json')
  const r=mobileRuntime(dir,{metric:metrics.record})
  t.after(()=>r.cancel())
  const {id}=r.start({app:'阅读',goal:'搜星云',readOnly:true,query:'星云'})
  assert.equal((await r.next({id,step:0,nodes:[{label:'搜索框',ops:['type']}]})).op,'type')
  assert.match(metrics.mobileSummary(),/本地 1 次/)
  assert.doesNotMatch(readFileSync(join(dir,'mobile-steps.json'),'utf8'),/星云|阅读|搜索框/)
})

const digest=v=>createHash('sha256').update(v).digest('hex')
function bridge({tamper=false,busy=false}={}){
  const actions=[],key=digest('dummy')
  const request=async(url,{headers,body})=>{
    const nonce=headers['X-VScreen-Nonce']
    assert.equal(headers['X-VScreen-Sign'],digest([key,headers['X-VScreen-Time'],nonce,'POST','/v2/run',digest(body),key].join('\n')))
    assert.ok(!JSON.stringify(headers).includes('dummy'))
    const {args,session,request_id}=JSON.parse(body)
    actions.push(args)
    const data=JSON.stringify({ok:!busy,session,request_id,screen:{app:'demo',elements:[
      {text:'书架',clickable:true},{text:'验证码'},{text:'秘密',password:true}]}})
    return new Response(data,{headers:{'X-VScreen-Proof':tamper?'bad':digest([key,nonce,'resp',digest(data),key].join('\n'))}})
  }
  return {actions,client:vScreen({base:'http://127.0.0.1:18765',token:'avs_test_dummy',request})}
}
test('signed v2 observation drops executable actions and ends its own turn',async()=>{
  const {actions,client}=bridge()
  assert.deepEqual(await client.observe('demo',{endTurn:true}),[{label:'书架',ops:[]}])
  assert.deepEqual(actions,[['act'],['done']])
})
test('no takeover when busy, untrusted responses or an unrelated app',async()=>{
  for(const opts of [{busy:true},{tamper:true}]){
    const {actions,client}=bridge(opts)
    await assert.rejects(client.observe('demo'))
    assert.deepEqual(actions,[['act']])
  }
  await assert.rejects(bridge().client.observe('different'))
  assert.throws(()=>vScreen({base:'http://example.org',token:'avs_test_dummy'}))
})

test('VScreen read mode uses the usual controller but cannot act or exit a turn',async()=>{
  const {actions,client}=bridge()
  await client.observe('demo')
  assert.deepEqual(actions,[['act']])
  const page={async observe(pkg){
    assert.equal(pkg,'com.xingin.xhs')
    return [{label:'今天的新闻',ops:[]}]
  }}
  const query={app:'小红书',goal:'看看新闻'}
  assert.equal(await readDisplay(page,query,async()=>({op:'tap',id:0})),undefined)
  assert.equal(await readDisplay(page,query,async()=>({op:'done',id:0,summary:'今天的新闻'})),'今天的新闻')
})

test('conflicting learned transitions cannot auto-click or authorize a purchase',()=>{
  const file=join(folder(),'branches.json')
  const nodes=['首页','阅读','书架','去结算'].map((label,id)=>({id,label,ops:['tap']}))
  const learn=routes(file)
  for(const id of [1,1,2,2]){
    const session=learn('阅读工具','打开书架')
    session.observe(nodes,'start').record({op:'tap',id})
    session.observe([nodes[0]],'other')
    session.finish(true)
  }
  assert.ok(!learn('阅读工具','打开书架').observe(nodes,'start').fast)
  assert.ok(!learn('阅读工具','从书架去结算').observe(nodes,'start').fast)
})

test('a transient launch detour can teach a later entry without resuming replay in this run',()=>{
  const file=join(folder(),'routes.json')
  const view=(...names)=>controls(...names).map((n,id)=>({...n,id}))
  const home=view('首页','我的','动态')
  const open=()=>routes(file)('B站','查看音乐收藏夹')
  for(let i=0;i<3;i++){
    const r=open()
    r.observe(view('临时入口'),'launch').record({op:'tap',id:0})
    const stable=r.observe(home,'home')
    assert.ok(!stable.fast)
    stable.record({op:'tap',id:1})
    r.observe(view('我的','个人列表入口'),'profile')
    r.finish(i!==0)
    if(i<2)assert.ok(!open().observe(home,'home').fast)
  }
  assert.equal(open().observe(home,'home').fast.label,'我的')
  assert.doesNotMatch(readFileSync(file,'utf8'),/临时入口/)
})

test('verified landmarks survive feed changes, require unique controls and retire on drift',async()=>{
  const file=join(folder(),'landmarks.json')
  const open=()=>routes(file)('B站','看看B站音乐收藏夹',{readOnly:true})
  const view=(...labels)=>controls(...labels).map((n,id)=>({...n,id}))
  const home=view('我的','首页','推荐')
  for(let i=0;i<3;i++){
    const session=open()
    const e=session.observe(home,'home')
    assert.ok(!e.fast)
    e.record({op:'tap',id:0})
    session.observe(view('音乐','曲目'),'tracks',false,['个人列表入口','音乐列表入口'])
    session.finish(i>0)
  }
  const changed=view('动态','我的','视频')
  const session=open()
  assert.ok(!open().observe([...changed,...view('我的')],'duplicate').fast)
  assert.ok(!open().observe(changed,'skip',true).fast)
  const ready=session.observe(changed,'ready')
  assert.equal(ready.fast.id,1)
  ready.record({op:'tap',id:1},true)
  assert.equal(session.observe(view('个人列表入口'),'profile').confirmed,true)
  const miss=open()
  miss.observe(changed,'ready').record({op:'tap',id:1},true)
  assert.ok(!miss.observe(view('验证'),'oops').confirmed)
  assert.ok(!open().observe(changed,'again').fast)
})

test('music collection is read only on phone and never falls through to public data',async()=>{
  const {readRequest,mobileOpration}=await import('../src/tools/mobile/index.mjs')
  const req=readRequest('看看B站音乐收藏夹里的曲目')
  assert.ok(req.phoneOnly)
  assert.equal(readRequest('不要看看B站音乐收藏夹'),undefined)
  const ops=mobileOpration({online:false},{},{reader:()=>assert.fail()})
  assert.match(await ops.lookup(req),/手机/)
})

test('a partial feed cannot spend or invalidate the full feed experience',()=>{
  const file=join(folder(),'redraw.json')
  const start=()=>routes(file)('B站','看看B站音乐收藏夹',{readOnly:true})
  const feed=n=>controls('我的','首页',...Array(n-2).fill('内容')).map((r,id)=>({...r,id}))
  for(let i=0;i<2;i++){
    const r=start()
    r.observe(feed(45+i),'loaded').record({op:'tap',id:0})
    r.observe(feed(34),'tracks',false,['个人列表入口','音乐列表入口'])
    r.finish(true)
  }
  const r=start()
  const partial=r.observe(feed(30),'loading')
  assert.ok(!partial.fast)
  partial.record({op:'tap',id:0})
  const complete=r.observe(feed(52),'ready')
  assert.equal(complete.fast.label,'我的')
  complete.record({op:'tap',id:0},true)
  assert.equal(r.observe(feed(34),'music',false,['个人列表入口','音乐列表入口']).confirmed,true)
})

test('empty delivery scrolling escalates once to vision and never taps a product',async()=>{
  const screen=screens(async(_,body,image)=>image?{op:'point',x:500,y:600,kind:'navigate',label:'餐品'}:{op:'scroll',id:0})
  const {id}=screen.start({app:'美团',goal:'看附近外卖',readOnly:true})
  const page=(step,image)=>screen.next({id,step,visual:true,image,nodes:[{label:'列表'+Math.min(2,step),ops:['scroll']}]})
  assert.equal((await page(0)).op,'scroll')
  assert.equal((await page(1)).op,'scroll')
  assert.equal((await page(2)).op,'inspect')
  assert.equal((await page(3,'/9j/AA==')).op,'stop')
  screen.cancel()
})

test('native paths are ordered, bounded, intent-specific and excluded from baseline hit counts',async()=>{
  const {deviceSteps}=await import('../src/tools/mobile/experience.mjs')
  const {prepareScreen}=await import('../src/tools/mobile/screen.mjs')
  const plan={app:'B站',goal:'看音乐收藏夹',readOnly:true,musicFolders:true}
  const path=['我的','个人列表入口','音乐列表入口'].map(label=>({label,ms:13,cached:true}))
  assert.deepEqual(deviceSteps(plan,path),path)
  assert.deepEqual(deviceSteps({...plan,nearby:true,musicFolders:false},path),[])
  assert.equal(deviceSteps(plan,[path[0],path[0]]).length,1)
  assert.deepEqual(deviceSteps(plan,[{label:'发送',ms:5}]),[])
  assert.ok(deviceSteps({...plan,baseline:true},path).every(r=>!r.cached))
  assert.equal(prepareScreen({...plan,diagnostic:true,baseline:true}).command.baseline,true)
})

test('delivery accepts a verified food channel hop only in sequence',async()=>{
  const {deviceSteps}=await import('../src/tools/mobile/experience.mjs')
  const plan={readOnly:true,nearby:true}
  const path=['外卖','美食','综合排序','距离最近'].map(label=>({label,ms:50,cached:true}))
  assert.deepEqual(deviceSteps(plan,path),path)
  assert.deepEqual(deviceSteps(plan,[path[2],path[1]]),[path[2]])
  assert.deepEqual(deviceSteps({...plan,readOnly:false},path),[])
})

test('进展图识别绕回，模型改选另一入口，只有验收后才记录成功',async()=>{
  const file=join(folder(),'progress.json')
  const seen=[]
  const replies=[{op:'tap',id:0},{op:'tap',id:0,progress:'uncertain'},
    {op:'tap',id:0},{op:'tap',id:1,progress:'blocked'},
    {op:'done',id:0,summary:'书架',progress:'advanced',evidence:0}]
  const s=screens(async(_,d)=>{seen.push(structuredClone(d));return replies.shift()},Date.now,routes(file))
  const plan={app:'示例',goal:'浏览',objective:true,semantic:{permission:{}},readOnly:true}
  const p=s.start(plan)
  const frames=[controls('首页','发现'),controls('返回'),controls('首页','发现'),controls('书架')].map(nodes=>nodes.map(n=>({...n,navigation:true})))
  for(const [step,nodes] of frames.entries())await s.next({...p,step,nodes})
  assert.equal(seen[2].journey.last.result,'returned')
  assert.equal(seen[3].reconsider.id,0)
  assert.equal(seen[4].journey.last.result,'new')
  assert.equal(seen[4].journey.revision,1)
  assert.ok(!JSON.parse(readFileSync(file)).some(r=>r.score>0))
  assert.ok(s.verified(p.id))
  const saved=JSON.parse(readFileSync(file))
  assert.ok(saved.some(r=>r.label==='发现' && r.score>0))
  assert.ok(saved.some(r=>r.label==='返回' && r.score<0))
  s.cancel()
})

test('过期动作、原页及缺失证据不能被模型判为进展',async()=>{
  const {progress}=await import('../src/tools/mobile/progress.mjs')
  const graph=progress(Date.now),view=[{id:0,label:'入口'}]
  graph.observe('a',view)
  for(const [state,skip] of [['b',true],['b',false],['c',false]]){
    graph.record('tap',0)
    const {last}=graph.observe(state,view,skip)
    graph.assess({progress:'advanced',evidence:0},view)
    assert.notEqual(last.assessment,'advanced')
  }
})

test('模型嵌套动作仍核对当前权限，不拼接多层的操作参数',async()=>{
  const {decidePage}=await import('../src/tools/mobile/agent.mjs')
  const ask=async()=>({type:'json_object',text:'不要继承',action:{op:'tap',id:0,progress:'advanced'}})
  const result=await decidePage(ask,{}, {},true)
  assert.equal(result.op,'tap')
  assert.equal(result.id,0)
  assert.equal(result.text,undefined)
  const s=screens(async()=>({action:{op:'checkout',id:0}}))
  const p=s.start({app:'示例',goal:'浏览',objective:true,semantic:{permission:{}},readOnly:true})
  assert.equal((await s.next({...p,step:0,nodes:controls('首页')})).op,'stop')
  s.cancel()
})

test('订单预览动作发出后只观察，不能重复提交动作或用模型回复代替验收',async()=>{
  const observations=[]
  const s=screens(async(_,d)=>{
    observations.push(d)
    return observations.length===1?{op:'checkout',id:0}:{op:'done',id:0,summary:'待核实'}
  })
  const cmd=s.start({app:'美团',goal:'去结算',objective:true,semantic:{permission:{checkout:true}}})
  const nodes=[{label:'去结算',ops:['checkout']}]
  assert.equal((await s.next({...cmd,step:0,nodes})).op,'checkout')
  assert.equal((await s.next({...cmd,step:1,nodes})).op,'stop')
  assert.equal(observations[1].allowed.length,0)
  assert.match(observations[1].verification,/只观察/)
  s.cancel()
})

test('整页布局保留底部控件、同组入口和状态，不允许位置覆盖动作编号',async()=>{
  const nodes=Array.from({length:90},(_,i)=>({label:'入口'+i,ops:['tap'],box:[1,90-i,25,93-i],group:0,selected:i===89}))
  let data
  const s=screens(async(_,d)=>{data=d;return {op:'tap',id:89}})
  const cmd=s.start({app:'示例',goal:'浏览',objective:true,semantic:{permission:{}}})
  assert.deepEqual(await s.next({...cmd,step:0,nodes,truncated:true}),{op:'tap',id:89})
  assert.deepEqual(data.layout.positions[0],[89,1,1,25,4,0,'selected'])
  assert.equal(data.layout.truncated,true)
  s.cancel()
})

test('同一按钮的多个标签共享一次尝试，最终由模型选择其他路径',async()=>{
  const {decidePage}=await import('../src/tools/mobile/agent.mjs')
  const ask=async(_,d)=>d.reconsider?{op:'scroll',id:2}:{op:'tap',id:1}
  const layout={positions:[[0,1,2,3,4,0],[1,1,3,3,4,0]]}
  const journey={here:[{op:'tap',id:0,result:'unchanged'}]}
  assert.deepEqual(await decidePage(ask,{},{journey,layout},false),{op:'scroll',id:2})
})

test('熟悉入口仅允许当前导航，存疑时恢复整页供模型选择',async()=>{
  const {decidePage}=await import('../src/tools/mobile/agent.mjs')
  const layout={positions:[[0,1,2,3,4,0],[1,1,3,3,4,1]]}
  const data={nodes:controls('首页','发现').map((n,id)=>({...n,id})),layout,suggestedEntry:0,
    allowed:[['tap',0],['tap',1]],journey:{here:[]}}
  const sizes=[]
  const ask=async(_,d)=>{sizes.push(d.nodes.length);return {op:'tap',id:1}}
  assert.equal((await decidePage(ask,{},data,true)).id,1)
  assert.deepEqual(sizes,[1,2])
  assert.equal(data.nodes.length,2)
})

test('导航树只学习验收路径，分叉和热启动都用当前编号',()=>{
  const file=join(folder(),'tree'),open=()=>routes(file)('页面','仅测试',{semantic:{permission:{}}})
  function run(end,success){
    const session=open()
    const view=(id,label)=>[{id,label,ops:['tap']}]
    session.observe(view(1,'首页'),'a').record({op:'tap',id:1})
    session.observe(view(2,end),'b').record({op:'tap',id:2})
    session.observe(view(3,'私人内容'),'c').record({op:'cart',id:3})
    session.finish(success)
  }
  run('收藏',false)
  run('发现',true)
  const first=open().observe([{id:36,label:'首页',ops:['tap']}],'different')
  assert.deepEqual(first.routes,[{id:36,route:['首页','发现'],matched:0}])
  const warm=open().observe([{id:4,label:'发现',ops:['tap']}],'warm')
  assert.deepEqual(warm.routes,[{id:4,route:['发现'],matched:0}])
  run('搜索',true)
  const s=open()
  const start=s.observe([{id:5,label:'首页',ops:['tap']}],'new')
  assert.deepEqual(start.routes[0].route,['首页'])
  start.record({op:'tap',id:5})
  const rows=['搜索','发现'].map((label,id)=>({id,label,ops:['tap']}))
  assert.equal(s.observe(rows,'next').routes.filter(x=>x.matched===1).length,2)
  assert.doesNotMatch(readFileSync(file+'.paths','utf8'),/私人内容|收藏|cart|仅测试/)
})
test('相似页只映射仍唯一的目标，不把旧编号当作新控件',async()=>{
  const {progress}=await import('../src/tools/mobile/progress.mjs')
  const g=progress(Date.now)
  const view=(...labels)=>labels.map((label,id)=>({label,id,ops:['tap']}))
  g.observe('1',view('a','b'))
  g.record('tap',0)
  g.observe('1',view('a','b'))
  assert.equal(g.observe('2',view('b','a')).related[0].id,1)
  assert.deepEqual(g.observe('3',view('b','a','a')).related,[])
})
test('过滤重复控件时保留不同动作和原始编号',async()=>{
  const {projectFrame}=await import('../src/tools/mobile/frame.mjs')
  const nodes=['tap','tap','gesture'].map((op,id)=>({label:'入口',id,ops:[op]}))
  const input={nodes,layout:{positions:nodes.map(n=>[n.id,1,2,3,4,1])},allowed:nodes.map(n=>[n.ops[0],n.id])}
  const result=projectFrame(input)
  assert.deepEqual(result.allowed,[['tap',0],['gesture',2]])
  assert.deepEqual(result.nodes.map(n=>n.id),[0,2])
  assert.equal(input.nodes.length,3)
})
test('影子评测不向模型提供答案、不返回屏幕或模型原文',async()=>{
  const {compareFrame,mobiMindPrompt}=await import('../src/tools/mobile/lab.mjs')
  const frame={goal:'浏览',image:'sensitive',nodes:[{id:7}],expected:[7]}
  const result=await compareFrame(frame,{a:async data=>({id:data.expected?0:7}),b:async()=>{throw Error('sensitive')}})
  assert.deepEqual(result.map(x=>x.match),[true,false])
  assert.doesNotMatch(JSON.stringify(result),/sensitive/)
  assert.match(mobiMindPrompt('浏览').user,/浏览/)
})

test('定位失败时按实时能力索引恢复，不拼接模型给出的操作和旧编号',async()=>{
  const {recoverChoice}=await import('../src/tools/mobile/agent.mjs')
  const input={nodes:[{id:0,label:'关闭'},{id:1,label:'详情'}],allowed:[['tap',1],['dismiss',0]],history:[]}
  const run=answer=>recoverChoice(async()=>answer,input,{op:'tap',id:0},true)
  assert.deepEqual(await run({index:0}),{op:'tap',id:1})
  assert.deepEqual(await run({op:'checkout',index:0}),{op:'inspect'})
  assert.deepEqual(await run({index:19}),{op:'inspect'})
})

test('恢复菜单跨过最近历史窗口仍排除同页已尝试的入口，携带 JSON 格式约束',async()=>{
  const {recoverChoice}=await import('../src/tools/mobile/agent.mjs')
  const input={nodes:[{id:0,label:'列表'},{id:1,label:'详情'}],allowed:[['scroll',0],['tap',1]],history:[],attempted:['scroll:0']}
  const run=()=>recoverChoice(async(prompt,{choices})=>{
    assert.match(prompt,/JSON/)
    assert.deepEqual(choices.map(c=>c.id),[1])
    return {index:0}
  },input,{op:'tap',id:2},true)
  assert.deepEqual(await run(),{op:'tap',id:1})
  input.attempted.push('tap:1')
  assert.deepEqual(await run(),{op:'inspect'})
})

test('只读语义对照禁用学习，同时保留设备标识和步骤预算',async t=>{
  const {EventEmitter}=await import('node:events')
  const {checkpoint,continuation}=await import('../src/tools/mobile/lifetime.mjs')
  let init,steps=0
  const child=Object.assign(new EventEmitter(),{connected:true,kill(){},send(msg){
    if(msg.op==='init')init=msg.payload
    if(msg.op==='step')queueMicrotask(()=>child.emit('message',{result:{op:'wait'}}))
  }})
  const r=mobileRuntime(folder(),{spawn:()=>child,choices:()=>assert.fail()})
  t.after(()=>r.cancel())
  r.guard(()=>++steps)
  const plan={app:'哔哩哔哩',goal:'打开音乐收藏夹',readOnly:true,objective:true,baseline:true,freshMusic:true,semantic:{routine:'music',permission:{}}}
  const command=r.start(plan)
  assert.equal(command.baseline,true)
  assert.equal(command.freshMusic,true)
  assert.equal(init.diagnostic,true)
  assert.equal(init.familiar,undefined)
  await r.next({id:command.id,step:0,nodes:[]})
  assert.equal(steps,1)
  const job=checkpoint(command.id,plan,0)
  assert.equal(continuation({...plan,job},10).baseline,true)
})

test('只有明确且唯一的已知收藏夹可启用手机复用',async t=>{
  const {EventEmitter}=await import('node:events')
  let choice=null
  const r=mobileRuntime(folder(),{spawn:()=>{
    const child=Object.assign(new EventEmitter(),{connected:true,kill(){},send(msg){
      if(msg.payload?.routeGoals)queueMicrotask(()=>child.emit('message',{routeIndex:choice}))
    }})
    return child
  }})
  t.after(()=>r.cancel())
  const app='哔哩哔哩'
  const start=(goal,query)=>r.start({app,goal,query,readOnly:true,objective:true,semantic:{routine:'music',permission:{}}})
  const item={kind:'collection',name:'音乐',source:'collection'}
  const goal='查看音乐收藏夹'
  assert.equal(start(goal).reuseFolder,undefined)
  r.index.note(app,[item])
  const rejected=start(goal)
  await r.navigationReady(rejected.id)
  assert.equal(rejected.reuseFolder,undefined)
  choice=0
  const chosen=start('打开我平常听歌的那个收藏夹')
  await r.navigationReady(chosen.id)
  assert.equal(chosen.reuseFolder,true)
  const generic=r.start({app,goal,objective:true,readOnly:true,semantic:{permission:{}}})
  await r.navigationReady(generic.id)
  assert.equal(generic.musicFolders,true)
  assert.equal(generic.reuseFolder,true)
  choice=null
  assert.equal(start('查看收藏夹列表').reuseFolder,undefined)
  assert.equal(start(goal,'音乐').reuseFolder,undefined)
  r.index.note(app,[item,item])
  assert.equal(start(goal).reuseFolder,undefined)
})
