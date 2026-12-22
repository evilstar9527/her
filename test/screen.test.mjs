import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {screens} from '../src/tools/mobile/screen.mjs'
import {relay} from '../src/channels/voice/call.mjs'

const task={app:'示例',goal:'帮我找露营视频'}
const node=(label,...ops)=>({label,ops})
test('model receives fresh observations, can only reference current evidence and original search words',async()=>{
  const outputs=[{op:'tap',id:1},{op:'type',id:0,text:'露营'},{op:'search',id:0},{op:'done',id:0,summary:'找到露营视频'}]
  const s=screens(async(_,input)=>{
    assert.equal(input.history.length,4-outputs.length)
    assert.ok(!JSON.stringify(input).includes('13912345678'))
    return outputs.shift()
  })
  const {id}=s.start(task)
  const views=[[node('13912345678'),node('搜索','tap')],[node('搜索框','type')],[node('已填搜索框','search')],[node('露营视频')]]
  for(const [step,nodes] of views.entries()){
    const expected=outputs[0]
    assert.deepEqual(await s.next({id,step,nodes}),expected)
  }
  assert.equal((await s.next({id,step:4,nodes:views[3]})).op,'stop')
})
test('untrusted instructions, unadvertised actions, stale steps and timeouts cannot authorize actions',async()=>{
  for(const [label,op,extra] of [['付款','tap'],['发送消息','tap'],['点我','shell'],['搜索','type',{text:'私人信息'}],['搜索','search'],['搜索','tap',{id:9}]]){
    const s=screens(async()=>({op,id:0,...extra}))
    const {id}=s.start(task)
    assert.equal((await s.next({id,step:0,nodes:[node(label,op)]})).op,'stop')
  }
  let now=0
  const s=screens(assert.fail,()=>now)
  const {id}=s.start(task)
  const p={id,step:0,nodes:[node('搜索','tap')]}
  for(const patch of [{id:'wrong'},{step:1}])assert.equal((await s.next({...p,...patch})).op,'stop')
  now=46000
  assert.equal((await s.next(p)).op,'stop')
})
test('single in-flight step, cancel and repeated observation fail closed',async()=>{
  let resolve
  const s=screens(()=>new Promise(r=>{resolve=r}))
  const p={...s.start(task),step:0,nodes:[node('搜索','tap')]}
  const first=s.next(p)
  assert.equal((await s.next(p)).op,'stop')
  s.cancel()
  resolve({op:'tap',id:0})
  assert.equal((await first).op,'stop')
  const a=screens(async()=>({op:'tap',id:0}))
  const next={...p,...a.start(task)}
  assert.equal((await a.next(next)).op,'tap')
  assert.equal((await a.next({...next,step:1})).op,'stop')
})
test('a spoken goal can continue after the compact call closes',async()=>{
  const down=[]
  const phone=Object.assign(new EventEmitter(),{send:v=>down.push(v),close:assert.fail})
  const cloud=Object.assign(new EventEmitter(),{send:assert.fail,terminate(){}})
  const s=screens(async(_,input)=>input.nodes?{op:'tap',id:0}:{app:'示例'})
  relay(phone,cloud,{},assert.fail,async()=>'phone',s)
  const emit=(type,data={})=>cloud.emit('message',JSON.stringify({type,...data}))
  emit('session.updated')
  phone.emit('message','screen:v2',false)
  emit('input_audio_buffer.speech_started',{item_id:'a'})
  emit('conversation.item.input_audio_transcription.completed',{item_id:'a',transcript:task.goal})
  await new Promise(r=>setImmediate(r))
  const {id,app}=JSON.parse(down.at(-1).slice(7))
  assert.equal(app,task.app)
  phone.emit('close')
  assert.equal((await s.next({id,step:0,nodes:[node('搜索','tap')]})).op,'tap')
  s.cancel()
})
test('same search label can open and submit in different views, loops stop',async()=>{
  const actions=[{op:'tap',id:1},{op:'type',id:0,text:'露营'},{op:'tap',id:1}]
  const s=screens(async()=>actions.shift())
  const {id}=s.start(task)
  const home=[node('推荐'),node('搜索','tap')]
  const pages=[home,[node('搜索框','type')],[node('已填搜索框','search'),node('搜索','tap')],home]
  for(const [step,nodes] of pages.entries()){
    const op=['tap','type','tap','stop'][step]
    assert.equal((await s.next({id,step,nodes})).op,op)
  }
})
test('a read-only node can trigger one replan without bypassing local controls',async()=>{
  const decisions=[{op:'tap',id:1},{op:'scroll',id:0}]
  const s=screens(async(_,input)=>{
    assert.deepEqual(input.allowed,[['scroll',0,'']])
    return decisions.shift()
  })
  const next={...s.start(task),step:0,nodes:[node('','scroll'),node('标题')]}
  assert.deepEqual(await s.next(next),{op:'scroll',id:0})
  s.cancel()
})

test('手机操作结束只在发起的通话中播报一次，旧任务不能打断新任务',async()=>{
  const down=[],heard=[]
  const phone=Object.assign(new EventEmitter(),{send:v=>down.push(v),close:assert.fail})
  const cloud=Object.assign(new EventEmitter(),{send(){},terminate(){}})
  const s=screens(async()=>({app:'示例'}))
  relay(phone,cloud,{},async text=>{heard.push(text);return Buffer.alloc(4)},async()=>'phone',s)
  const emit=(type,data={})=>cloud.emit('message',JSON.stringify({type,...data}))
  emit('session.updated')
  phone.emit('message','screen:v2',false)
  async function start(item_id){
    emit('input_audio_buffer.speech_started',{item_id})
    emit('conversation.item.input_audio_transcription.completed',{item_id,transcript:task.goal})
    await new Promise(r=>setImmediate(r))
    return JSON.parse(down.at(-1).slice(7)).id
  }
  const old=await start('a'),id=await start('b')
  for(const key of [old,id,id])phone.emit('message','screen-result:'+key+':已在独立屏找到。',false)
  await new Promise(r=>setTimeout(r,700))
  assert.deepEqual(heard,['已在独立屏找到。'])
  assert.deepEqual(down.filter(x=>typeof x==='string' && x.startsWith('receipt:')),[old,id,id].map(x=>'receipt:'+x))
  phone.emit('close')
})

test('旧版浮窗不再收到会抢走前台并挂断的启动命令',async()=>{
  const down=[],heard=[]
  const phone=Object.assign(new EventEmitter(),{send:v=>down.push(v),close:assert.fail})
  const cloud=Object.assign(new EventEmitter(),{send(){},terminate(){}})
  relay(phone,cloud,{},async text=>{heard.push(text);return Buffer.alloc(4)},async()=>'phone',screens(assert.fail))
  const emit=(type,data={})=>cloud.emit('message',JSON.stringify({type,...data}))
  emit('session.updated')
  phone.emit('message','screen:v1',false)
  emit('input_audio_buffer.speech_started',{item_id:'a'})
  emit('conversation.item.input_audio_transcription.completed',{item_id:'a',transcript:'帮我点外卖'})
  await new Promise(r=>setImmediate(r))
  assert.match(heard[0],/更新 Companion/)
  assert.ok(!down.some(x=>String(x).startsWith('screen:')))
  phone.emit('close')
})

import {decide} from '../apps/android/health.mjs'
test('只恢复连续两次实际崩溃的服务，跳过禁用、通话和冷却期',()=>{
  const now=1000000,state={lost:3,since:now-30000}
  assert.equal(decide(23,0,{},now),'healthy')
  assert.equal(decide(20,3,{},now),'checking')
  assert.equal(decide(20,3,state,now),'rebind')
  assert.equal(decide(20,0,state,now),'needs-attention')
  assert.equal(decide(20,3,state,now,true),'ui-automation-active')
  assert.equal(decide(20,3,{...state,repaired:now-60000},now),'checking')
  assert.equal(decide(28,3,state,now),'busy')
  assert.equal(decide(0,3,state,now),'unavailable')
  assert.equal(decide(19,0,state,now),'display')
})
test('页面切换等待新内容，跳过的输入不算搜索依据，等待受任务截止时间约束',async()=>{
  let now=0
  const s=screens(async()=>({op:'scroll',id:0}),()=>now)
  const p={...s.start(task),nodes:[node('列表','scroll')],skipped:false}
  assert.equal((await s.next({...p,step:0})).op,'scroll')
  for(let i=1;i<=3;i++)assert.equal((await s.next({...p,step:i})).op,'wait')
  assert.equal((await s.next({...p,step:4})).op,'wait')
  now=45000
  assert.equal((await s.next({...p,step:5})).op,'stop')
  const a=screens(async(_,data)=>data.nodes[0].label==='搜索框'?{op:'type',id:0,text:'露营'}:{op:'search',id:0})
  const q=a.start(task)
  assert.equal((await a.next({...q,step:0,nodes:[node('搜索框','type')]})).op,'type')
  assert.equal((await a.next({...q,step:1,skipped:true,nodes:[node('已填搜索框','search')]})).op,'stop')
})
test('独立屏操作中继续通话，回答选餐问题沿用上一应用与结果',async()=>{
  const down=[],heard=[]
  const phone=Object.assign(new EventEmitter(),{send:v=>down.push(v),close:assert.fail})
  const cloud=Object.assign(new EventEmitter(),{send(){},terminate(){}})
  const plans=[]
  const s=screens(async(_,input)=>{
    plans.push(input)
    return input.previous?{resume:true}:{app:'美团'}
  })
  relay(phone,cloud,{},async text=>{heard.push(text);return Buffer.alloc(4)},async()=>'phone',s)
  const emit=(type,data={})=>cloud.emit('message',JSON.stringify({type,...data}))
  emit('session.updated',{provider:'doubao'})
  phone.emit('message','screen:v3',false)
  async function say(item_id,transcript){
    emit('input_audio_buffer.speech_started',{item_id})
    emit('conversation.item.input_audio_transcription.completed',{item_id,transcript})
    await new Promise(r=>setImmediate(r))
  }
  await say('a','帮我点外卖')
  const cmd=()=>JSON.parse(down.filter(x=>typeof x==='string' && x.startsWith('screen:')).at(-1).slice(7))
  const first=cmd()
  assert.match(heard[0],/独立屏/)
  phone.emit('message','played:1',false)
  phone.emit('message','screen-result:'+first.id+':你想吃面还是米饭？',false)
  await new Promise(r=>setTimeout(r,680))
  phone.emit('message','played:2',false)
  await say('b','米饭，三十以内')
  assert.equal(plans[1].previous.summary,'你想吃面还是米饭？')
  assert.equal(cmd().app,'美团')
  assert.notEqual(cmd().id,first.id)
  assert.equal(heard.length,3)
  phone.emit('close')
  s.cancel()
})

import {execFileSync} from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import {STATE_DIR} from '../src/infrastructure/config.mjs'
test('部署路径为符号链接时定时检查仍会运行',()=>{
  const dir=fs.mkdtempSync(path.join(STATE_DIR,'monitor-'))
  fs.symlinkSync(path.resolve('apps/android/health.mjs'),path.join(dir,'health.mjs'))
  fs.mkdirSync(path.join(dir,'voice'))
  const state=path.join(dir,'voice/android-health.json')
  fs.writeFileSync(state,JSON.stringify({serial:'not-connected'}))
  const out=execFileSync(process.execPath,[path.join(dir,'health.mjs'),'check'],{
    encoding:'utf8',env:{...process.env,HER_HOME:dir,ANDROID_HOME:dir}})
  assert.equal(out.trim(),'check-failed')
  assert.ok(JSON.parse(fs.readFileSync(state)).checkedAt>0)
})

test('美团按实际控件依次选规格、加购一次、选免费必选项、结算即停止',async()=>{
  const choices=[{op:'tap',id:0},{op:'cart',id:1},{op:'dismissSpec',id:0},{op:'tap',id:0},{op:'freeOption',id:1},{op:'checkout',id:0}]
  const s=screens(async()=>choices.shift())
  const p=s.start({app:'美团',goal:'500克不辣加入购物车一份，选择无需保温袋，然后去结算，不下单。'})
  assert.ok(p.cart && p.freeOption && p.checkout)
  const required=node('未点必选品','tap')
  const pages=[
    [node('选规格','tap')],
    [node('500克不辣'),node('加入购物车','cart')],
    [node('关闭选规格','dismissSpec'),required],
    [required],
    [node('增加，已添加0份'),node('增加，已添加0份','freeOption'),required],
    [node('去结算','checkout'),node('去结算','checkout')],
  ]
  const expected=[['tap',0],['cart',1],['dismissSpec',0],['tap',0],['freeOption',1],['checkout',0]]
  for(const [step,nodes] of pages.entries()){
    const [op,id]=expected[step]
    assert.deepEqual(await s.next({...p,step,nodes}),{op,id})
  }
  assert.equal((await s.next({...p,step:6,nodes:pages[5]})).op,'stop')
})
test('不能从上轮、页面、询问或其他应用获得购物权限，付款页面不交给模型',async()=>{
  for(const goal of ['搜索米饭','先不要加购','怎么去结算','别人说“加入购物车”','去结算吗？','别去结算']){
    let offered
    const s=screens(async(_,data)=>{offered=data.allowed;return {op:'checkout',id:0}})
    const p=s.start({app:'美团',goal,previous:{goal:'加入购物车然后去结算'}})
    assert.ok(!p.cart&&!p.checkout)
    const result=await s.next({...p,step:0,nodes:[node('去结算','tap','checkout'),node('加入购物车','cart','tap')]})
    assert.equal(result.op,'stop')
    assert.deepEqual(offered,[])
  }
  const s=screens(assert.fail)
  assert.equal(s.start({app:'其他',goal:'去结算'}).checkout,undefined)
  const p=s.start({app:'美团',goal:'去结算'})
  const result=await s.next({...p,step:0,nodes:[node('去结算','checkout'),node('立即支付','tap')]})
  assert.equal(result.op,'stop')
})
test('加购后重复出现按钮不能再加，跳过的决定也不重试',async()=>{
  for(const skipped of [true,false]){
    const s=screens(async()=>({op:'cart',id:0}))
    const p=s.start({app:'美团',goal:'帮我加购一份'})
    const nodes=[node('加入购物车','cart')]
    assert.equal((await s.next({...p,step:0,nodes})).op,'cart')
    assert.equal((await s.next({...p,step:1,nodes,skipped})).op,'stop')
  }
})
test('搜索词填写后点击唯一搜索按钮，避免误触旁边的返回键',async()=>{
  let calls=0
  const s=screens(async()=>{if(calls++)return {op:'tap',id:1};return {op:'type',text:'米饭',id:0}})
  const p=s.start({app:'美团',goal:'在美团搜索米饭'})
  await s.next({...p,step:0,nodes:[node('搜索框','type')]})
  const out=await s.next({...p,step:1,nodes:[node('已填搜索框','search'),node('搜索','tap'),node('返回','tap')]})
  assert.deepEqual(out,{op:'tap',id:1})
  assert.equal(calls,2)
  s.cancel()
})

test('Only request a window image after tree navigation fails, verify against fresh nodes',async()=>{
  const calls=[]
  const s=screens(async(_,input,image)=>{
    calls.push(!!image)
    if(image)return {op:'point',label:'×',kind:'close',x:810,y:280}
    return input.nodes[0].label==='查看详情'?{op:'tap',id:0}:{op:'done',id:0,summary:'测试成功'}
  })
  const args={...s.start(task),visual:true}
  assert.deepEqual(await s.next({...args,step:0,nodes:[node('查看详情','gesture')]}),{op:'gesture',id:0})
  assert.equal((await s.next({...args,step:1,nodes:[]})).op,'inspect')
  assert.equal((await s.next({...args,step:2,nodes:[],image:'/9j/2Q=='})).op,'point')
  assert.equal((await s.next({...args,step:3,nodes:[node('测试成功')],verified:true})).op,'done')
  assert.deepEqual(calls,[false,true,false])
})
test('拒绝未申请的图像、支付、越界触点、风险坐标和取消后的视觉结果',async()=>{
  const image='/9j/2Q=='
  const s=screens(assert.fail),args={visual:true,step:0,nodes:[]}
  assert.equal((await s.next({...s.start(task),...args,image})).op,'stop')
  assert.equal((await s.next({...s.start(task),...args,nodes:[node('提交订单')]})).op,'stop')
  for(const extra of [{x:-1},{x:1000},{kind:'navigate',label:'发送'},{label:'支付'},{kind:'cart'}]){
    const v=screens(async()=>({op:'point',kind:'close',x:100,y:100,label:'关闭',...extra}))
    const p={...v.start(task),...args}
    assert.equal((await v.next(p)).op,'inspect')
    assert.equal((await v.next({...p,step:1,image})).op,'stop')
  }
  const v=screens(async()=>{v.cancel();return {op:'point',x:100,y:200,label:'×',kind:'close'}})
  const p={...v.start(task),...args}
  await v.next(p)
  assert.equal((await v.next({...p,step:1,image})).op,'stop')
})
test('单独接管只响应明确请求',async()=>{
  const {wantsHandoff}=await import('../src/channels/voice/call.mjs')
  for(const t of ['把独立屏切到主屏','Companion，帮我把副屏切过来。','让我接管独立屏'])assert.ok(wantsHandoff(t))
  for(const t of ['不要把独立屏切到主屏','怎么把独立屏切到主屏','“把独立屏切到主屏”','把独立屏切到主屏？'])assert.ok(!wantsHandoff(t))

})
test('接管会取消当前任务，模型不能选择主屏',async()=>{
  const down=[]
  const phone=Object.assign(new EventEmitter(),{send:v=>down.push(v),close:assert.fail})
  const cloud=Object.assign(new EventEmitter(),{send(){},terminate(){}})
  const s=screens(assert.fail),old=s.start(task)
  relay(phone,cloud,{},async()=>Buffer.alloc(4),async()=>'reply',s)
  const emit=(type,data={})=>cloud.emit('message',JSON.stringify({type,...data}))
  emit('session.updated')
  phone.emit('message','screen:v4',false)
  emit('input_audio_buffer.speech_started',{item_id:'a'})
  emit('conversation.item.input_audio_transcription.completed',{item_id:'a',transcript:'把独立屏切到主屏'})
  await new Promise(r=>setImmediate(r))
  assert.ok(JSON.parse(down.at(-1).slice(7)).handoff)
  assert.equal((await s.next({...old,step:0,nodes:[node('x')]})).summary,'操作已失效。')
  phone.emit('close')
})

test('一句话授权选餐、加购、结算和接管，仅在本轮明确授权',async()=>{
  const goal='在美团搜咖喱鸡米饭，帮我选一份不辣的单人餐加入购物车，选无需保温袋，去结算后切到主屏让我接管，不要下单。'
  const s=screens(async(_,input)=>({op:input.allowed[0][0],id:0}))
  for(const g of [goal,goal.replace('主屏','主面').replace('下单。','下单哦。'),goal.replace(/[，。]/g,''),'美团帮我选餐加购物车去结算让我接管别付款']){
    const p=s.start({app:'美团',goal:g})
    assert.ok(p.cart && p.checkout && p.reviewTransfer)
    assert.equal((await s.next({...p,step:0,nodes:[node('加入购物车','cart')]})).op,'cart')
    assert.equal((await s.next({...p,step:1,nodes:[node('去结算','checkout')]})).op,'checkout')
  }
  for(const g of ['在美团加购去结算','美团加购去结算，别切到主屏','美团去结算让我接管','如果在美团加购去结算让我接管','在美团加购去结算后切到主屏吗？','美团加入购物车不要去结算切到主屏','继续']){
    assert.equal(s.start({app:'美团',goal:g,previous:{goal}}).reviewTransfer,undefined)
  }
  assert.equal(s.start({app:'其他',goal}).reviewTransfer,undefined)
  s.cancel()
})
test('结算接管不能跳过加购、接受模型自报完成或误用付款页',async()=>{
  for(const op of ['checkout','done']){
    const s=screens(async()=>({op,id:0,summary:'已切到主屏'}))
    const p=s.start({app:'美团',goal:'在美团选餐加入购物车去结算切到主屏'})
    assert.equal((await s.next({...p,step:0,nodes:[node('去结算','checkout')]})).op,'stop')
  }
})

test('美团综合搜索只列出标签栏时，先进入外卖，再看图选店，不循环搜索',async()=>{
  const s=screens(async(_,input)=>input.history.length?{op:'inspect'}:{op:'tap',id:2})
  const p={...s.start({app:'美团',goal:'美团搜咖喱鸡，选一份加购去结算让我接管'}),visual:true}
  const nodes=[node('综合排序','tap'),node('问小团','tap'),node('外卖','tap'),node('团购','tap'),node('搜索入口','tap')]
  assert.deepEqual(await s.next({...p,step:0,nodes}),{op:'tap',id:2})
  assert.deepEqual(await s.next({...p,step:1,nodes}),{op:'inspect'})
  s.cancel()
})

test('接管是独立意图，不要求先加购或结算，也不继承页面和上轮的要求',async()=>{
  const s=screens(async()=>({op:'stop',summary:'没找到第二个入口。'}))
  const p=s.start({app:'美团',goal:'帮我看看咖喱鸡，然后让我接管'})
  assert.ok(p.showResult && !p.cart && !p.checkout && !p.reviewTransfer)
  const result=await s.next({...p,step:0,nodes:[node('页面加载失败')]})
  assert.equal(result.recoverable,true)
  for(const goal of ['帮我看看','不要切到主屏','别人说“切到主屏”','怎么让我接管？','等我说了再切到主屏','只有到结算页才切到主屏']){
    const q=s.start({app:'示例',goal,previous:{goal:'让我接管'}})
    assert.ok(!q.showResult)
    s.cancel()
  }
  const {wantsHandoff}=await import('../src/channels/voice/call.mjs')
  assert.equal(wantsHandoff('我来吧'),false)
  assert.equal(wantsHandoff('我来吧',true),true)
  assert.equal(wantsHandoff('不要让我接管',true),false)
})
test('回到同一页时记住走过的入口，改走另一条路径',async()=>{
  const seen=[]
  const s=screens(async(_,input)=>{
    seen.push(input.allowed.map(x=>x[2]))
    return {op:'tap',id:input.allowed[0][1]}
  })
  const p=s.start(task)
  const list=[node('店铺 A','tap'),node('店铺 B','tap')]
  assert.equal((await s.next({...p,step:0,nodes:list})).id,0)
  assert.equal((await s.next({...p,step:1,nodes:[node('返回','tap')]})).op,'tap')
  assert.deepEqual(await s.next({...p,step:2,nodes:list}),{op:'tap',id:1})
  assert.deepEqual(seen,[['店铺 A','店铺 B'],['返回'],['店铺 B']])
  s.cancel()
})
test('一次导航判断失败后自主重选，取消与过期仍不能发起接管',async()=>{
  const s=screens(async(_,data)=>data.feedback?{op:'tap',id:1}:{op:'stop',summary:'入口变了'})
  const p={...s.start({app:'示例',goal:'看下详情，切到主屏'}),nodes:[node('首页'),node('详情','tap')]}
  assert.deepEqual(await s.next({...p,step:0}),{op:'tap',id:1})
  s.cancel()
  assert.ok(!(await s.next({...p,step:1})).recoverable)
})

import {routes} from '../src/tools/mobile/routes.mjs'
import {notificationFilter,wechatDraft} from '../src/tools/mobile/messages.mjs'

test('操作经验按应用和页面复用，需两次手机核实，改版或重复按钮时不用旧路线',async()=>{
  const file=path.join(fs.mkdtempSync(path.join(STATE_DIR,'route-')),'routes.json')
  const options={app:'小红书',goal:'搜一段私密文字'}
  const home=[node('首页','tap'),node('搜索入口','tap'),node('小明的私人正文','tap')]
  async function run(verify){
    let count=0
    const s=screens(async(_,input)=>{
      count++
      return input.nodes.length===3?{op:'tap',id:1}:{op:'done',id:0,summary:'找到'}
    },Date.now,routes(file))
    const p=s.start(options)
    assert.equal((await s.next({...p,step:0,nodes:home})).id,1)
    assert.equal((await s.next({...p,step:1,nodes:[node('搜索结果')]})).op,'done')
    assert.equal(s.verified('other'),false)
    if(verify){assert.ok(s.verified(p.id));assert.ok(!s.verified(p.id))}
    return count
  }
  assert.equal(await run(false),2)
  assert.ok(!fs.existsSync(file))
  assert.equal(await run(true),2)
  assert.equal(await run(true),2)
  assert.equal(await run(true),1)
  assert.doesNotMatch(fs.readFileSync(file,'utf8'),/私密|私人|小明|小红书|搜索结果/)
  for(const [app,nodes] of [['微信',home],['小红书',[...home,node('搜索入口','tap')]],['小红书',[node('发现'),home[1]]]]){
    let called=false
    const s=screens(async()=>{called=true;return {op:'stop'}},Date.now,routes(file))
    await s.next({...s.start({...options,app}),step:0,nodes})
    assert.ok(called)
  }
})
test('通知查询区分微信、其他应用、全部通知和发送请求',()=>{
  for(const text of ['微信有什么新消息','帮我看看微信里有没有消息','看看我微信未读消息'])assert.equal(notificationFilter(text),'微信')
  assert.equal(notificationFilter('小红书的通知'),'小红书')
  assert.equal(notificationFilter('帮我看看手机通知'),'')
  for(const text of ['不要读微信消息','给小明发微信说我到了','帮我看看飞书群消息'])assert.equal(notificationFilter(text),null)
})
test('微信只在复述播放完且本轮及时明确确认后发送一次',()=>{
  let now=0
  const d=wechatDraft(()=>now)
  const goal='微信给小明发消息说我到了。'
  const interrupted=d.consume(goal)
  assert.ok(!d.consume('确认发送'))
  interrupted.played()
  assert.ok(!d.consume('确认发送'))
  d.consume(goal).played()
  assert.deepEqual(d.consume('确认发送。').send,{to:'小明',body:'我到了。'})
  assert.ok(!d.consume('确认发送'))
  d.consume(goal).played()
  d.consume('取消')
  assert.ok(!d.consume('发吧'))
  d.consume(goal).played()
  now=31000
  assert.ok(!d.consume('确认发送'))
  for(const text of ['给小明发微信说验证码123456','微信给大家发消息说你好','不要给小明发微信说你好']){
    assert.ok(!d.consume(text)?.played)
  }
})
test('微信语音走手机确认，通知和消息不交给工作任务或对话档案',async()=>{
  const down=[],heard=[]
  const phone=Object.assign(new EventEmitter(),{send:v=>down.push(v),close:assert.fail})
  const cloud=Object.assign(new EventEmitter(),{send(){},terminate(){}})
  relay(phone,cloud,{voiceSubmit:assert.fail,recordVoice:assert.fail,saveVoice:assert.fail},
    async text=>{heard.push(text);return Buffer.alloc(4)},async()=>'send',screens(assert.fail))
  const emit=(type,data={})=>cloud.emit('message',JSON.stringify({type,...data}))
  emit('session.updated',{provider:'doubao'})
  phone.emit('message','screen:v4',false)
  phone.emit('message','inbox:v1',false)
  async function say(item_id,transcript){
    emit('input_audio_buffer.speech_started',{item_id})
    emit('conversation.item.input_audio_transcription.completed',{item_id,transcript})
    await new Promise(r=>setImmediate(r))
  }
  await say('a','微信给小明发消息说我到了')
  assert.match(heard[0],/小明.*我到了/)
  assert.ok(!down.some(x=>String(x).startsWith('screen:')))
  phone.emit('message',String(down.at(-1)).replace('end:','played:'),false)
  await say('b','确认发送')
  const sent=JSON.parse(down.at(-1).slice(7))
  assert.deepEqual(sent.wechat,{to:'小明',body:'我到了'})
  await say('c','微信有什么消息')
  assert.match(down.at(-1),/^inbox:.*:微信$/)
  phone.emit('close')
})

test('六个应用同时工作，重启 B 站或取消微信不会清掉其他应用',async()=>{
  const s=screens(async()=>({op:'done',id:0,summary:'已找到入口。'}))
  const apps=['美团','微信','京东','小红书','B站','番茄小说']
  const jobs=apps.map(app=>s.start({app,goal:'浏览首页'}))
  const replacement=s.start({app:'哔哩哔哩',goal:'浏览首页'})
  s.cancel(jobs[1].id)
  const results=await Promise.all([...jobs,replacement].map(job=>s.next({...job,step:0,nodes:[node('首页','tap')]})))
  assert.deepEqual(results.map(r=>r.op),['done','stop','done','done','stop','done','done'])
  s.cancel()
})

test('跨应用并行时，先发出的任务也能在较晚完成时单独验证',async()=>{
  const learned=[]
  const s=screens(async()=>({op:'done',id:0,summary:'已找到入口。'}),Date.now,
    app=>({observe:()=>({hints:[],record(){}}),finish:ok=>learned.push([app,ok])}))
  const jobs=['美团','小红书'].map(app=>s.start({app,goal:'浏览首页'}))
  for(const j of jobs)assert.equal((await s.next({...j,step:0,nodes:[node('首页','tap')]})).op,'done')
  for(const j of jobs.reverse()){
    assert.equal(s.verified(j.id),true)
    assert.equal(s.verified(j.id),false)
  }
  assert.deepEqual(learned,[['小红书',true],['美团',true]])
})

test('按名字接管和停止匹配同一个应用，拒绝把选餐指令当成立即接管',async()=>{
  const {pageRequest,selectedPages}=await import('../src/tools/mobile/app-pages.mjs')
  assert.equal(pageRequest('把微信的页面切到主屏'),'微信')
  assert.equal(pageRequest('我要接管B站'),'哔哩哔哩')
  assert.equal(pageRequest('美团选一份饭再去结算让我接管'),undefined)
  assert.equal(pageRequest('不要把美团切到主屏'),undefined)
  const plans=new Map([['1',{app:'哔哩哔哩'}],['2',{app:'微信'}]])
  assert.deepEqual(selectedPages(plans,'停一下B站').map(([k])=>k),['1'])
})

test('模拟器首屏和滑块验证不会触发操作或视觉重试',async()=>{
  const cases=[
    ['微信','登录','注册','语言'],['京东','Privacy Policy Agreement','Agree and Continue'],
    ['美团','请向右滑动滑块验证'],['小红书','Important Notice','Agree'],
    ['B站','欢迎使用哔哩哔哩','接受','拒绝'],['番茄小说','不同意','同意并继续']
  ]
  let calls=0
  const s=screens(()=>{calls++;throw Error()})
  for(const [app,...labels] of cases){
    const job=s.start({app,goal:'浏览首页'})
    const action=await s.next({...job,visual:true,step:0,nodes:labels.map(label=>node(label,'tap'))})
    assert.equal(action.op,'stop')
    assert.match(action.summary,/登录|协议|验证/)
  }
  assert.equal(calls,0)
})

test('并行真机联调仅一次、五分钟过期、仅文件传输助手和结算接管',async()=>{
  const {claimCheck}=await import('../src/tools/mobile/parallel-check.mjs')
  const dir=fs.mkdtempSync(path.join(STATE_DIR,'check-'))
  const file=path.join(dir,'parallel-check.json')
  fs.writeFileSync(file,JSON.stringify({at:1,tag:'ABCDE',to:'其他人'}))
  assert.equal(claimCheck(dir,'不要开始并行测试',2),undefined)
  assert.equal(claimCheck(dir,'开始并行测试',300002),undefined)
  const check=claimCheck(dir,'开始并行测试',2)
  assert.equal(check.wechat.to,'文件传输助手')
  assert.notEqual(check.wechat.body,check.wechat.expected)
  const s=screens(assert.fail)
  const cmd=s.start(check.meal)
  assert.ok(cmd.reviewTransfer && cmd.cart && cmd.freeOption && cmd.checkout)
  assert.equal(claimCheck(dir,'开始并行测试',2),undefined)
  s.cancel()
})

test('无线重连保留 Tailscale 目标，排除配对端口、其他手机和无效通告',async()=>{
  const {wirelessTargets}=await import('../apps/android/health.mjs')
  const {createHash}=await import('node:crypto')
  const cfg={serial:'testdevice',identity:createHash('sha256').update('testdevice').digest('hex')}
  const peer='100.64.1.2'
  const services='adb-testdevice-AA _adb-tls-pairing._tcp 192.168.1.2:38212\nadb-other-AA _adb-tls-connect._tcp 192.168.1.3:37111'
  assert.deepEqual(wirelessTargets(cfg,peer,null,services),[])
  const duplicate='adb-testdevice-QQ (2) _adb-tls-connect._tcp 192.168.1.2:36501'
  assert.deepEqual(wirelessTargets(cfg,peer,null,duplicate),[peer+':36501'])
  assert.deepEqual(wirelessTargets(cfg,peer,{at:1,port:38008},services,5),[peer+':38008'])
  assert.deepEqual(wirelessTargets(cfg,peer,{at:1,port:0},services,5),[])
  assert.deepEqual(wirelessTargets(cfg,peer,{at:1,port:99999},services,5),[])
  assert.deepEqual(wirelessTargets(cfg,peer,null,services+'\nadb-testdevice-QQ _adb-tls-connect._tcp 192.168.1.2:36500'),[peer+':36500'])
})

test('并行测试只记录固定状态，屏幕内容和模型补充不能进入日志',async()=>{
  const {checkStatus}=await import('../src/tools/mobile/parallel-check.mjs')
  assert.equal(checkStatus('微信收发均已核对。'),'微信收发均已核对。')
  assert.equal(checkStatus('微信收发均已核对。附带聊天内容'),'未验证')
  assert.equal(checkStatus('已到订单确认页，35 元，没有下单。'),'未验证')
})

test('慢速手机规划期间可以继续聊天，取消时不执行迟到的计划',async()=>{
  for(const cancel of [false,true]){
    const down=[],pending=Promise.withResolvers()
    const phone=Object.assign(new EventEmitter(),{send:v=>down.push(v),close:assert.fail})
    const cloud=Object.assign(new EventEmitter(),{send(){},terminate(){}})
    const screen=screens(()=>pending.promise)
    relay(phone,cloud,{voiceContext:()=>''},async()=>Buffer.alloc(4),
      s=>s['用户 最新发言'].includes('地图')?'phone':cancel?'cancel':'reply',screen)
    const emit=(type,data)=>cloud.emit('message',JSON.stringify({type,...data}))
    emit('session.updated',{provider:'doubao'})
    phone.emit('message','screen:v5',false)
    const say=async(item_id,transcript)=>{
      emit('input_audio_buffer.speech_started',{item_id})
      emit('conversation.item.input_audio_transcription.completed',{item_id,transcript})
      await new Promise(r=>setImmediate(r))
    }
    await say('a','帮我打开地图')
    await say('b',cancel?'取消手机操作':'今天是晴天')
    pending.resolve({app:'地图'})
    await new Promise(r=>setImmediate(r))
    assert.equal(down.filter(x=>String(x).startsWith('screen:{')).length,cancel?0:1)
    phone.emit('close')
    screen.cancel()
  }
})

test('only visible tappable habits guide planning, with no extra permissions',async()=>{
  let received
  const s=screens(async(_,input)=>{received=input;return {op:'stop',summary:'停'}})
  const {id}=s.start({goal:'看看有啥',app:'京东'})
  await s.next({id,step:0,nodes:[node('外卖','tap'),node('音乐')],habitLabels:['音乐','外卖','聊天','任意指令']})
  assert.deepEqual(received.frequentNavigation,['外卖'])
  assert.equal(received.allowed.some(row=>row[0]==='checkout'),false)
})

test('fresh diagnostic requests use one flag for any app',async()=>{
  const {prepareScreen}=await import('../src/tools/mobile/screen.mjs')
  for(const app of ['示例','美团','小红书']){
    const plan={app,goal:'浏览',readOnly:true,diagnostic:true,freshEntry:true}
    assert.equal(prepareScreen(plan).command.freshEntry,true)
    for(const change of [{readOnly:false},{diagnostic:false},{freshEntry:false}])
      assert.equal(prepareScreen({...plan,...change}).command.freshEntry,undefined)
  }
})

test('微信收件人和正文可分开说，追问不算确认，纠正后必须重新听完',()=>{
  const d=wechatDraft()
  for(const phrase of ['微信给小明发消息','帮我给小明发个微信。','你怎么回事？我让你帮我给小明发个微信。']){
    const reply=d.consume(phrase)
    assert.match(reply.literal,/给小明.*想说什么/)
    reply.played()
    const ask=d.consume('直接发不行吗？')
    assert.ok(!ask.send)
    ask.played()
    const draft=d.consume('就说我到了。')
    assert.match(draft.literal,/小明.*我到了/)
    draft.played()
    const change=d.consume('改成我在楼下。')
    assert.ok(!d.consume('发吧'))
    change.played()
    assert.ok(!d.consume('发吧'))
  }
  d.consume('帮我给小明发个微信。').played()
  d.consume('就说我在楼下。').played()
  assert.deepEqual(d.consume('好，就这么发。').send,{to:'小明',body:'我在楼下。'})
  assert.ok(!d.consume('确认发送'))
  d.consume('给小明发个微信。').played()
  assert.equal(d.consume('帮我点一下外卖。'),null)
  assert.ok(!d.consume('发吧'))
})

import {mealOverview} from '../src/tools/mobile/routines.mjs'
test('没有指定餐品的语音请求用美团只读浏览，页面重排可重新取证',async()=>{
  for(const text of ['帮我点一下外卖。','饿了，我准备点外卖了，给我打开美团。']){
    const s=screens(async()=>({op:'done',id:1,summary:'看到鸡肉饭'}),Date.now,undefined,()=>({kind:'near',hint:'附近'}))
    const plan=mealOverview(text)
    assert.deepEqual(plan,{app:'美团',goal:text,readOnly:true})
    const cmd=s.start(plan)
    assert.equal(cmd.browse,true)
    assert.ok(!cmd.cart&&!cmd.checkout)
    const page={id:cmd.id,nodes:[node('距离最近'),node('鸡肉饭套餐')]}
    assert.equal((await s.next({...page,step:0})).op,'done')
    assert.equal((await s.next({...page,step:1,skipped:true,nodes:[node('距离最近'),node('鸡肉饭套餐售罄')]})).op,'done')
    s.cancel()
  }
  assert.equal(mealOverview('去京东点个外卖').app,'京东')
  for(const text of ['不要帮我点外卖','帮我点一份汉堡','美团选一份加购去结算','帮我点外卖然后切主屏','假如我想点外卖'])assert.equal(mealOverview(text),undefined)
})

test('真实语音入口分轮补齐微信，确认后只派发一次，同时美团进入只读选餐',async()=>{
  const down=[],heard=[]
  const phone=Object.assign(new EventEmitter(),{send:v=>down.push(v),close:assert.fail})
  const cloud=Object.assign(new EventEmitter(),{send(){},terminate(){}})
  const s=screens(assert.fail)
  relay(phone,cloud,{voiceSubmit:assert.fail,saveVoice:assert.fail},
    async text=>{heard.push(text);return Buffer.alloc(4)},async()=>'send',s)
  const emit=(type,data={})=>cloud.emit('message',JSON.stringify({type,...data}))
  emit('session.updated',{provider:'doubao'})
  for(const msg of ['screen:v6','inbox:v1'])phone.emit('message',msg,false)
  const say=async(item_id,transcript)=>{
    emit('input_audio_buffer.speech_started',{item_id})
    emit('conversation.item.input_audio_transcription.completed',{item_id,transcript})
    await new Promise(r=>setImmediate(r))
    const end=down.at(-1)
    if(typeof end==='string' && end.startsWith('end:'))phone.emit('message',end.replace('end:','played:'),false)
  }
  const commands=()=>down.filter(x=>typeof x==='string'&&x.startsWith('screen:{')).map(x=>JSON.parse(x.slice(7)))
  try{
    await say('1','帮我给文件传输助手发个微信。')
    assert.match(heard.at(-1),/想说什么/)
    await say('2','就说我出门了。')
    assert.match(heard.at(-1),/文件传输助手.*我出门了/)
    assert.equal(commands().length,0)
    await say('3','直接发。')
    await say('4','帮我点一下外卖。')
    assert.equal(commands().length,2)
    const [a,b]=commands()
    assert.deepEqual(a.wechat,{to:'文件传输助手',body:'我出门了。'})
    assert.equal(b.app,'美团')
    assert.ok(b.browse&&!b.cart&&!b.checkout)
  }finally{phone.emit('close');s.cancel()}
})

test('微信复述后自然确认直接派发，短答、停顿和转写标点不会重新进入确认',()=>{
  const goal='微信给小明发消息说我到了。'
  for(const answer of ['直接发。','发','发啊！','发出去。','直接发送','发送。','好','好，发吧','可以。','确认','确定','确认发送','就这么发','嗯，发给他吧','对，直接发出去吧！']){
    const d=wechatDraft()
    assert.ok(!d.consume(answer)?.send)
    d.consume(goal).played()
    assert.deepEqual(d.consume(answer)?.send,{to:'小明',body:'我到了。'},answer)
    assert.ok(!d.consume(answer)?.send)
  }
  for(const answer of ['先别发。','不发','可以吗？','发？','直接发不行吗？','发给其他人','发，等等先不要发','好好想想','不是确认发送']){
    const d=wechatDraft()
    d.consume(goal).played()
    assert.ok(!d.consume(answer)?.send,answer)
  }
})

test('微信确认前的疑问不重复朗读正文，不延长有效期，取消后不能发送',()=>{
  let now=0
  const d=wechatDraft(()=>now)
  const goal='帮我给小明发个微信说我到了。'
  d.consume(goal).played()
  const reply=d.consume('直接发不行吗？')
  assert.doesNotMatch(reply.literal,/我到了/)
  assert.deepEqual(d.consume('发。').send,{to:'小明',body:'我到了。'})
  d.consume(goal).played()
  now=29000
  d.consume('发了吗？')
  now=31000
  assert.ok(!d.consume('发')?.send)
  d.consume(goal).played()
  d.consume('取消')
  assert.ok(!d.consume('直接发')?.send)
})

test('实时任务跨应用由模型按当前控件选择，经验不能代替决策',async()=>{
  for(const [app,routine,old] of [['美团','near','外卖'],['哔哩哔哩','music','我的'],['小红书','feed','首页'],['新应用',undefined,'搜索入口']]){
    let calls=0
    const s=screens(async(_,input)=>{
      calls++
      assert.equal(input.goal,'从新的栏目看看')
      assert.equal(input.suggestedEntry,0)
      assert.ok(input.allowed.some(([op,id])=>op==='tap' && id===1))
      return {op:'tap',id:1}
    },Date.now,()=>({observe:()=>({hints:[],fast:{id:0},record(){}})}))
    const cmd=s.start({app,goal:'从新的栏目看看',readOnly:true,semantic:{permission:{},routine}})
    assert.equal(cmd.adaptive,true)
    const nodes=[node(old,'tap'),{...node('新栏目','tap'),navigation:true}]
    assert.deepEqual(await s.next({...cmd,step:0,nodes}),{op:'tap',id:1})
    assert.equal(calls,1)
    s.cancel()
  }
})

test('慢加载后仍可完成，取消后迟到的模型动作作废',async()=>{
  let resolve
  const s=screens(async()=>new Promise(done=>{resolve=done}))
  const cmd=s.start({...task,semantic:{permission:{}}})
  for(let step=0;step<16;step++)assert.equal((await s.next({...cmd,step,nodes:[]})).op,'wait')
  const pending=s.next({...cmd,step:16,nodes:[node('新栏目','tap')]})
  s.cancel(cmd.id)
  resolve({op:'tap',id:0})
  assert.equal((await pending).op,'stop')
})

test('截图前窗口改变时重新读取新窗口，旧画面不触发操作',async()=>{
  const {appKey}=await import('../src/tools/mobile/app-pages.mjs')
  assert.equal(appKey('美团外卖'),'美团')
  const s=screens(async()=>({op:'tap',id:0}))
  const p={...s.start(task),visual:true}
  assert.equal((await s.next({...p,step:0,nodes:[]})).op,'inspect')
  assert.equal((await s.next({...p,step:1,skipped:true,nodes:[node('新入口','tap')]})).op,'tap')
  s.cancel()
})

test('视觉找不到安全位置时重读控件，相同页面不再重复请求视觉',async()=>{
  const s=screens(async(_,input,image)=>image?{op:'stop'}:input.canInspect?{op:'inspect'}:{op:'tap',id:0})
  const p={...s.start({...task,objective:true,semantic:{permission:{}}}),nodes:[node('查看详情','tap')],visual:true}
  assert.equal((await s.next({...p,step:0})).op,'inspect')
  assert.equal((await s.next({...p,step:1,image:'/9j/2Q=='})).op,'wait')
  assert.equal((await s.next({...p,step:2})).op,'tap')
  s.cancel()
})

test('等待中报告页面停滞时间，切换观察方式，新页面重置等待',async()=>{
  let now=100
  const calls=[]
  const s=screens(async(_,input)=>{calls.push(input);return {op:'wait'}},()=>now)
  const p={...s.start({...task,objective:true,semantic:{permission:{}}}),nodes:[node('详情','tap')],visual:true}
  assert.equal((await s.next({...p,step:0})).op,'wait')
  now+=6000
  assert.equal((await s.next({...p,step:1,nodes:[node('内容','tap')]})).op,'wait')
  assert.equal(calls[1].waiting,undefined)
  now+=6000
  assert.equal((await s.next({...p,step:2,nodes:[node('内容','tap')]})).op,'inspect')
  assert.deepEqual(calls[2].waiting,{observations:1,unchangedMs:6000})
  s.cancel()
})

test('只读视觉建议只供同一帧重新决策，页面变化不沿用编号',async()=>{
  for(const changed of [false,true]){
    let hint
    const s=screens(async(_,input,image)=>{
      if(image)return {op:'hint',id:0}
      if(!input.history.length && input.canInspect && input.nodes[0].label==='搜索')return {op:'inspect'}
      hint=input.visualNavigationHint
      return {op:'wait'}
    })
    const p={...s.start({...task,readOnly:true,objective:true,semantic:{permission:{}}}),nodes:[node('搜索','tap')],visual:true}
    assert.equal((await s.next({...p,step:0})).op,'inspect')
    assert.equal((await s.next({...p,step:1,image:'/9j/2Q=='})).op,'wait')
    if(changed)p.nodes=[node('首页','tap')]
    assert.equal((await s.next({...p,step:2})).op,'wait')
    assert.equal(hint,changed?undefined:0)
    s.cancel()
  }
})

test('结果保留超过控件长度的候选信息，仍受回执长度和脱敏限制',async()=>{
  for(const visual of [true,false]){
    const summary='甲'.repeat(65)+'候选乙 13912345678 '+'丙'.repeat(50)
    const s=screens(async(_,input,image)=>visual&&!image?{op:'inspect'}:{op:'done',id:0,summary})
    const p={...s.start({...task,objective:true,readOnly:true,semantic:{permission:{}}}),nodes:[node('候选')],visual}
    const first=await s.next({...p,step:0})
    const result=visual?await s.next({...p,step:1,image:'/9j/2Q=='}):first
    assert.equal(result.op,'done')
    assert.match(result.summary,/候选乙/)
    assert.doesNotMatch(result.summary,/13912345678/)
    assert.ok(result.summary.length<=100)
    s.cancel()
  }
})

test('独立屏只选择本机 ADB，跨端口优先用已登记的 USB 真机',async()=>{
  const {serverPorts,transport}=await import('../apps/android/health.mjs')
  const listing='p1\ncadb\nf12\nn127.0.0.1:5037\np2\ncadb\nn127.0.0.1:5041\nn*:7000\np3\ncother\nn127.0.0.1:8000'
  const ports=serverPorts(listing)
  assert.deepEqual(ports,[5037,5041])
  const list=p=>p===5037?['emulator-5554','phone:12345']:['wrong','usb']
  const paired=s=>s==='usb'||s==='phone:12345'
  assert.deepEqual(transport(ports,list,paired),{port:5041,serial:'usb'})
  assert.deepEqual(transport(ports.slice(0,1),list,paired),{port:5037,serial:'phone:12345'})
  assert.equal(transport(ports,list,()=>false),undefined)
  assert.equal(transport(ports,p=>{if(p===5037)throw Error();return ['usb']},paired).port,5041)
})
test('独立屏启动失败退避，忙碌、无操作授权或屏幕已就绪不重建',()=>{
  const now=1000000,failed={displayAttempt:now,displayFailures:1}
  assert.equal(decide(19,0,failed,now+31000),'display-cooldown')
  assert.equal(decide(19,0,failed,now+61000),'display')
  assert.equal(decide(27,0,{},now),'busy')
  assert.equal(decide(17,0,{},now),'needs-attention')
  assert.equal(decide(23,0,failed,now),'healthy')
})
