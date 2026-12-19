import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {semantic} from '../src/memory/semantic.mjs'
import {activity,macLabel} from '../src/life/activity.mjs'
import {threads} from '../src/mind/reflection.mjs'
import {companionCore} from '../src/core/mobile.mjs'
const day=86400000,start=Date.parse('2026-12-15T11:00:00+08:00')

test('语义候选按重要性排序，改写期间的旧请求不能返回已撤回的原话',async()=>{
  const rows=[{at:start,text:'甲'},{at:start-day*45,text:'乙',important:true},{at:start,text:'丙'}]
  const index=semantic(()=>rows,async texts=>texts.map(t=>t==='丙'?[0,1]:[1,0]))
  await index.warm()
  assert.deepEqual((await index.search('问题',start)).map(x=>x.text),['乙','甲'])
  const inflight=index.search('问题',start)
  rows.length=0
  assert.deepEqual(await inflight,[])
})
test('手机状态与任务回执分离，拒收过期、未知和锁屏前台信息',()=>{
  const db={},a=activity(db,()=>{})
  const core=companionCore({observePhone:x=>a.phone(x,start)},null)
  const socket=Object.assign(new EventEmitter(),{terminate:assert.fail,send:assert.fail})
  core.bind(socket)
  const sample={at:start,app:'chat',screen:'locked',headset:true,charging:false}
  const send=x=>socket.emit('message',JSON.stringify({activity:{...sample,...x}}),false)
  send({at:start-day})
  send({app:'个人内容'})
  assert.equal(a.day(start).length,0)
  send({})
  assert.match(a.context('我今天做了什么',start),/锁屏.*耳机/)
  assert.doesNotMatch(a.context('我今天做了什么',start),/微信/)
  assert.equal(a.context('你好',start),'')
})
test('相邻样本合并，离线、日期、暂停、重启与清空有边界',()=>{
  const db={},a=activity(db,()=>{})
  for(const dt of [0,90000,600000,day])a.record('Mac',macLabel('dev.herdr.app'),start+dt)
  assert.equal(db.activity.rows.length,3)
  assert.match(a.context('昨天我做了什么',start+day),/11:00–11:01 Mac 开发/)
  a.control('暂停生活感知')
  a.record('Mac','微信',start+day*2)
  assert.equal(a.day(start).length,0)
  const b=activity(db,()=>{})
  b.control('恢复生活感知')
  assert.equal(b.day(start+day*2).length,0)
  b.control('清空生活感知')
  assert.equal(db.activity.rows.length,0)
})
function fixture(){
  const db={notes:[{id:1,at:start-day,quote:'我想弄懂光照对蓝晒的影响',source:'a',kind:'goal'}],
    journal:{entries:[]},curiosity:{finds:[]}}
  let result={}
  const open=()=>threads({db,grams:t=>new Set(t),parse:async body=>{
    const input=JSON.parse(body)
    if(input.plan)assert.equal(input.plan.goal,'蓝晒与光照有什么关系？')
    return result
  },persist(){},companionState:()=>({}),recent:()=>[],root:process.env.HER_HOME})
  return {db,open,set:x=>{result=x}}
}
test('跨天研究计划从证据推进，重启续办，同日、旧引用和空结果不冒充新证据',async()=>{
  const {open,set,db}=fixture()
  set({sources:[1],idea:'我想试着比较不同光照。',question:'蓝晒与光照有什么关系？',keywords:['sunlight']})
  await open().think(start)
  const p=db.thinking.plans[0]
  assert.equal(p.status,'active')
  db.curiosity.finds.push({id:1,at:start+10000,topic:'蓝晒',fact:'光源不同'})
  set({sources:[2],progress:{decision:'revise',finding:'光源也要比较',next:'寻找反例'}})
  await open().think(start+7*3600000)
  assert.equal(p.history.length,0)
  await open().think(start+day)
  assert.equal(p.history.length,1)
  assert.match(open().context('你的长期计划',start+day),/寻找反例/)
  await open().think(start+2*day)
  assert.equal(p.history.length,1)
  db.curiosity.finds.push({id:2,at:start+2*day+1,topic:'光照',fact:'曝光时间不同'})
  set({sources:[3],progress:{decision:'finish',finding:'要同时记录时间和光源'}})
  await open().think(start+3*day)
  assert.equal(p.status,'done')
  db.curiosity.finds[0].feedback='mute'
  assert.deepEqual(open().planRows(),[])
  open().invalidate(db.notes[0])
  assert.equal(db.thinking.plans.length,0)
})
test('七天没有证据则搁置，不把重复思考算成进展',async()=>{
  const {open,set,db}=fixture()
  set({sources:[1],idea:'我想比较不同光照。',question:'蓝晒与光照有什么关系？'})
  await open().think(start)
  set({})
  await open().think(start+8*day)
  assert.equal(db.thinking.plans[0].status,'retired')
})
test('同项目跨主题关联与周月归纳从有效原话重建',()=>{
  const {open,db}=fixture()
  const entities=[{type:'项目',name:'Companion'}]
  db.journal.entries.push({id:'c',at:start-25*day,user:'Companion 的初衷是长期陪伴',entities},
    {id:'b',at:start-5*day,user:'Companion 有一条时间线',entities})
  const t=open()
  assert.match(t.context('时间线',start),/长期陪伴/)
  assert.match(t.context('上个月的事情',start),/长期陪伴/)
  assert.doesNotMatch(t.context('上周聊了什么',start),/长期陪伴/)
  db.journal.entries.shift()
  assert.doesNotMatch(t.context('上个月的事情',start),/长期陪伴/)
})

test('Mac 本地中文模型在相似句式干扰下找到无共有双字词的原话',{skip:process.platform!=='darwin'},async t=>{
  const rows=['我想让 Companion 成为我终身的人工智能伙伴','昨天去了美团选外卖','今天写代码',
    '我们说过的那个软件现在怎么样了','我在想明天的工作怎么安排'].map(text=>({at:start,text}))
  const m=semantic(()=>rows)
  await m.warm()
  const same=await m.search(rows[0].text,start)
  if(!same.length)return t.skip('当前 Mac 没有可用的中文句向量模型')
  const results=await m.search('之前我们讨论过的那个可以陪伴我一生的项目',start)
  assert.deepEqual(results.map(x=>x.text),[rows[0].text])
  assert.deepEqual(await m.search('上次提过的作曲家',start),[])
})

test('多批预热期间的新增和删除在同一次完成后可见，同日限定先于去重和排名',async()=>{
  const rows=Array.from({length:35},(_,i)=>({at:start,text:String(i)}))
  const sizes=[]
  const m=semantic(()=>rows,async batch=>{
    sizes.push(batch.length)
    if(sizes.length===1){
      rows.shift()
      rows.push({at:start-day,text:'34'},{at:start-day,text:'新增'})
      void m.warm()
    }
    return batch.map(()=>[1])
  })
  await m.warm()
  assert.ok(sizes.length>=3 && Math.max(...sizes)<=12)
  assert.deepEqual((await m.search('查询',start,x=>x.at<start)).map(x=>x.text),['34','新增'])
  assert.deepEqual(await m.search('查询',start,x=>x.text==='0'),[])
})
