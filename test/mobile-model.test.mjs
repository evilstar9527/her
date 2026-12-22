import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mobileModel} from '../src/tools/mobile/model.mjs'
import {screens} from '../src/tools/mobile/screen.mjs'

function fixture(...responses){
  const calls=[]
  const ask=mobileModel({key:async()=>'test',fallbackKey:async()=>'backup-test',request:async(url,init)=>{
    calls.push({...JSON.parse(init.body),url,auth:init.headers.authorization,redirect:init.redirect})
    const value=responses.shift()
    if(typeof value==='number')return new Response('',{status:value})
    return Response.json({choices:[{message:{content:value}}]})
  }})
  return {ask,calls}
}
test('DeepSeek handles planning, bounded action context and JPEG observations',async()=>{
  const {ask,calls}=fixture('{"app":"阅读"}','{"op":"tap","id":1}','{"op":"stop"}')
  await ask('plan',{goal:'打开阅读'})
  await ask('step',{nodes:[{label:'首页'},{label:'书架'}],allowed:[['tap',1,'书架']],history:Array(8).fill({op:'scroll'}),experience:[{label:'书架'}]})
  await ask('vision',{goal:'查看书架'},'/9j/abc')
  assert.equal(calls.length,3)
  assert.ok(calls.every(c=>c.model==='deepseek-flash' && c.thinking.type==='disabled' && c.enable_thinking===undefined && c.redirect==='error' && c.url==='https://api.deepseek.com/chat/completions' && c.auth==='Bearer test'))
  const input=JSON.parse(calls[1].messages[1].content)
  assert.deepEqual(input.allowed,[['tap',1]])
  assert.equal(input.history.length,5)
  assert.equal(input.experience[0].label,'书架')
  assert.equal(calls[2].messages[1].content[0].image_url.url,'data:image/jpeg;base64,/9j/abc')
})
test('inference errors use one fallback, a valid stop is final',async()=>{
  for(const error of [429,503,'invalid']){
    const {ask,calls}=fixture(error,'{"op":"wait"}')
    assert.equal((await ask('step',{})).op,'wait')
    assert.equal(calls[1].auth,'Bearer backup-test')
    assert.notEqual(calls[0].url,calls[1].url)
    assert.deepEqual(calls.map(c=>c.model),['deepseek-flash','qwen3.5-flash'])
  }
  const {ask,calls}=fixture('{"op":"stop"}')
  assert.equal((await ask('step',{})).op,'stop')
  assert.equal(calls.length,1)
})
test('auth failure and missing credentials never retry',async()=>{
  const {ask,calls}=fixture(401)
  await assert.rejects(ask('step',{}),/unavailable/)
  assert.equal(calls.length,1)
  await assert.rejects(mobileModel()('step',{}),/unavailable/)
})
test('search navigation uses model selection and fabricated node cannot execute',async()=>{
  const {ask,calls}=fixture('{"op":"tap","id":0}','{"op":"tap","id":999}')
  const s=screens(ask)
  const {id}=s.start({app:'阅读',goal:'搜月亮',query:'月亮',readOnly:true})
  const nodes=[{label:'搜索入口',ops:['tap']}]
  assert.equal((await s.next({id,step:0,nodes})).op,'tap')
  assert.equal(calls.length,1)
  const b=s.start({app:'阅读',goal:'去我的书架'})
  assert.equal((await s.next({id:b.id,step:0,nodes})).op,'stop')
  assert.equal(calls.length,2)
  s.cancel()
})

test('页面读图走独立凭据，不借用对话令牌',async()=>{
  const read=mobileModel({settings:{model:'qwen3-vl-plus',timeoutMs:500},key:assert.fail,
    fallbackKey:async()=>'visual',request:async(url,init)=>{
      assert.equal(init.headers.authorization,'Bearer visual')
      assert.equal(JSON.parse(init.body).model,'qwen3-vl-plus')
      assert.equal(init.redirect,'error')
      return Response.json({choices:[{message:{content:'{"rows":[]}'}}]})
    }})
  assert.deepEqual(await read('observe',{},'/9j/abc'),{rows:[]})
})
test('观察员不接收用户预期，验收必须引用同一帧中存在的结果，图像不能产生点击',async()=>{
  const {reader}=await import('../src/tools/mobile/perception.mjs')
  const input={goal:'查看旅行日志',controls:[{id:3,ops:['tap']}]}
  const extract=async(_,data,image)=>{
    assert.deepEqual(data,{})
    assert.equal(image,'frame')
    return {rows:['书架中的旅行日志'],op:'point'}
  }
  for(const [audit,want] of [
    [{supported:true,row:0,summary:'已看到旅行日志'},'done'],
    [{supported:true,subject:'书架',row:0,summary:'书架里没看到目标'},'observe'],
    [{supported:true,row:1,summary:'已看到旅行日志'},'observe'],
    [{supported:true,row:0,summary:'不存在的结果'},'observe'],
    [{supported:false,id:3},'hint'],[{supported:false,id:4},'observe'],[{op:'point'},'observe']
  ]){
    const run=reader(extract,async(_,data,image)=>{
      assert.equal(image,'frame')
      assert.deepEqual(data.rows,['书架中的旅行日志'])
      return {subject:'旅行日志',...audit}
    })
    assert.equal((await run(input,'frame')).op,want)
  }
})
test('重复标签只允许模型共同确认的唯一当前控件，原始坐标不能交给手机',async()=>{
  const {reader}=await import('../src/tools/mobile/perception.mjs')
  const controls=[0,1].map(id=>({id,label:'搜索',ops:['tap']}))
  const positions=[[0,0,0,25,20],[1,40,10,75,25]]
  const run=reader(async()=>({rows:[]}),async()=>({supported:false,id:1,description:'文字搜索'}),async()=>({x:550,y:180,op:'point'}))
  assert.deepEqual(await run({controls,positions},'frame'),{op:'hint',id:1})
  assert.deepEqual(await run({controls,positions:[[0,0,0,80,40],positions[1]]},'frame'),{op:'observe'})
  assert.deepEqual(await run({controls,positions:[[0,40,10,75,25]]},'frame'),{op:'observe'})
})

test('营销浮层仅在两次独立观察一致时使用现有关闭能力',async()=>{
  const {reader}=await import('../src/tools/mobile/perception.mjs')
  const check=dismiss=>reader(async()=>({rows:[],dismiss:[500,750]}),
    async()=>({supported:false,dismiss}))({goal:'只查看',controls:[]},'frame')
  assert.deepEqual(await check([503,750]),{op:'point',kind:'close',label:'×',x:500,y:750})
  for(const other of [[500,800],undefined,[500,750,0],['500',750]])
    assert.deepEqual(await check(other),{op:'observe'})
})

test('只读检索不把联想建议、无关条目或页面缺席当成搜索结果',async()=>{
  const {reader}=await import('../src/tools/mobile/perception.mjs')
  const ask=async(page,title)=>reader(async()=>({page,rows:[title]}),
    async()=>({supported:true,row:0,subject:'其他',summary:'旅行日志近期更新'}))(
      {goal:'查找旅行日志',query:'旅行日志',controls:[]},'frame')
  assert.equal((await ask('suggestions','旅行日志')).op,'observe')
  assert.equal((await ask('results','其他')).op,'observe')
  assert.equal((await ask('results','旅行日志')).op,'done')
})

test('范围浏览按当页用途与行内原文验收，转交视觉观察供下一步重规划',async()=>{
  const {reader}=await import('../src/tools/mobile/perception.mjs')
  const ask=(surface,proof)=>reader(async()=>({surface,rows:['旅行日志 第一章']}),
    async(_,data)=>{assert.equal(data.surface,surface);return {supported:true,row:0,subject:'旅行日志',summary:'旅行日志 第一章',...proof}})(
      {goal:'读旅行日志',controls:[]},'frame')
  assert.deepEqual(await ask('推荐广告',{}),{op:'observe',surface:'推荐广告'})
  assert.equal((await ask('个人书架',{scope:'收藏已选中',quote:'第六章'})).op,'observe')
  assert.equal((await ask('个人书架',{scope:'收藏已选中',quote:'第一章'})).op,'done')
})
