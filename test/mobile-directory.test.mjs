import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync,statSync} from 'node:fs'
import {join} from 'node:path'
import {STATE_DIR} from '../src/infrastructure/config.mjs'
import {directory,collections,familiar,selection} from '../src/tools/mobile/directory.mjs'
import {mobileDialogue} from '../src/tools/mobile/dialogue.mjs'
import {paths} from '../src/tools/mobile/paths.mjs'
const day=86400000
const folder=()=>mkdtempSync(join(STATE_DIR,'objects-'))
const contact=name=>({kind:'contact',name,source:'send'})
test('频率、时间衰减和 LRU 分开；候选和重复读取不会给旧对象续期',()=>{
  let now=day
  const dir=folder(),db=directory(dir,()=>now)
  db.note('微信',[contact('小王'),contact('小王')],true)
  db.note('微信',[contact('小王')],true)
  db.note('微信',[contact('小李')],true)
  assert.equal(db.contact('小王').score,2)
  now+=day*14
  db.note('微信',[{...contact('小王'),source:'recent'}])
  assert.equal(db.contact('小王').score,1)
  db.note('微信',[contact('小李')],true)
  assert.equal(db.list('微信')[0].name,'小李')
  assert.equal(db.list('飞书').length,0)
  now+=day*76
  assert.equal(db.contact('小王'),undefined)
  assert.equal(directory(dir,()=>now).list('微信').length,1)
  for(let i=0;i<65;i++)db.note('微信',[contact('对象'+i)],true)
  assert.equal(db.list('微信').length,64)
  assert.equal(db.contact('对象0'),undefined)
  assert.ok(db.contact('对象64'))
})
test('微信同名候选不根据次数发送，输入只附当前提及区间',async()=>{
  const folderPath=folder(),db=directory(folderPath)
  db.note('微信',[contact('小林'),contact('小林'),contact('其他人'),contact('验证码123456')])
  db.note('微信',[contact('小林')],true)
  let input
  const d=mobileDialogue(async(_,v)=>{input=v;return {action:'compose',speech:'request',app:'微信',to:'小林',body:'你好'}},{directory:db})
  const r=await d.resolve('用微信给小林发你好')
  assert.ok(!r.send)
  assert.match(r.literal,/同名/)
  assert.doesNotMatch(JSON.stringify(input),/其他人/)
  const file=join(folderPath,'mobile-directory.json')
  assert.doesNotMatch(readFileSync(file,'utf8'),/你好|验证码/)
  assert.equal(statSync(file).mode&0o777,0o600)
})
test('收藏夹只在结构化列表识别。别名映射到唯一可用节点，不存其他页面标题',()=>{
  const nodes=['音乐列表入口','82个内容','learn','2个内容','不持久化'].map((label,id)=>({label,id,ops:['tap']}))
  const rows=collections(nodes)
  assert.deepEqual(rows.map(r=>r.name),['音乐','learn'])
  assert.equal(familiar(rows,nodes,'我的音乐收藏夹')[0].id,0)
  assert.equal(familiar(rows,[...nodes,nodes[0]],'音乐').length,0)
  assert.equal(selection(nodes,{op:'tap',id:0},'音乐',null,rows).name,'音乐')
  assert.equal(selection(nodes,{op:'tap',id:4},'音乐','merchant'),undefined)
  assert.deepEqual(collections(nodes.slice(2)),[])
})
test('相同前缀优先近期多次核实的路线，之后新路线可反超',()=>{
  const file=join(folder(),'tree'),key='a'.repeat(24)
  let now=day
  const view=['首页','发现'].map((label,id)=>({label,id,ops:['tap']}))
  const open=()=>paths(file,key,/^(首页|发现)$/,()=>now)
  const run=id=>{
    const p=open()
    p.observe(view,'1').record({op:'tap',id})
    p.observe([],'2')
    p.finish(true)
  }
  run(1);run(1);run(0)
  assert.equal(open().observe(view,'1').candidates[0].id,1)
  now+=28*day;run(0)
  assert.equal(open().observe(view,'1').candidates[0].id,0)
})

test('已读取的音乐收藏夹在新任务中映射到现在的入口，专名能缩短目标描述',async()=>{
  const {planner}=await import('../src/tools/mobile/planner.mjs')
  const root=folder(),db=directory(root)
  db.note('B站',collections([{label:'音乐列表入口'},{label:'82个内容'}]))
  const saved=directory(root).list('哔哩哔哩')
  const p=planner(async()=>({destination:'我的音乐收藏夹'}),{familiar:saved,readOnly:true,goal:'打开我的音乐收藏夹'},join(root,'audit'))
  const input={nodes:[],allowed:[]}
  await p.prepare(input)
  assert.equal(input.plan.destination,'音乐')
  assert.equal(familiar(saved,[{id:12,label:'音乐列表入口',ops:['tap']}],'听音乐')[0].id,12)
})

test('本人绑定的备注和昵称共享查找入口，读测试只接受已绑定 ID，重名不猜',async()=>{
  const {claimReadCheck}=await import('../src/tools/mobile/parallel-check.mjs')
  const {writeFileSync}=await import('node:fs')
  const dir=folder(),db=directory(dir)
  db.bindWechat('abc','小明')
  const {id}=db.identity('小明')
  for(const name of ['小明','abc','A B C','ABC']){
    const agent=mobileDialogue(null,{directory:db,think:async()=>({execution:{tool:'compose',app:'微信',to:name,body:'晚上好'}})})
    const message=await agent.resolve('给'+name+'发微信说晚上好')
    assert.deepEqual(message.send,{to:'abc',body:'晚上好'})
  }
  const check=contactId=>{
    writeFileSync(join(dir,'read-check.json'),JSON.stringify({app:'微信',contactId,at:1,body:'不能发送',to:'其他人'}))
    return claimReadCheck(dir,2)
  }
  assert.equal(check('abc'),undefined)
  assert.deepEqual(check(id),{app:'微信',diagnostic:true,lookup:{to:'abc',lookup:true}})
  assert.equal(claimReadCheck(dir,2),undefined)
  db.bindWechat('xyz','小明')
  assert.equal(db.identity('小明').ambiguous,true)
})

test('绕回后降权失败路径，下次从已确认的其他入口开始',()=>{
  const file=join(folder(),'branches')
  const open=()=>paths(file,'b'.repeat(24),/^(首页|发现)$/,()=>day)
  const view=['首页','发现'].map((label,id)=>({label,id,ops:['tap']}))
  for(const id of [0,1]){
    const p=open()
    p.observe(view,'list').record({op:'tap',id})
    p.observe([],'result')
    p.finish(true)
  }
  const p=open()
  p.observe(view,'list').record({op:'tap',id:0})
  p.observe(view,'list')
  p.assess({op:'tap',id:0,result:'unchanged',assessment:'blocked'})
  p.finish(false)
  assert.deepEqual(open().observe(view,'list').candidates.map(x=>x.id),[1])
})

test('收藏识别不依赖应用和固定音乐分类，单独出现数字不能创建收藏',()=>{
  const listing=['收藏夹','旅行','18篇笔记','研究','2 items'].map(label=>({label}))
  assert.deepEqual(collections(listing).map(r=>r.name),['旅行','研究'])
  assert.deepEqual(collections(listing.slice(1)),[])
})
