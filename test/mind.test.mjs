import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {mkdtempSync} from 'node:fs'
import {STATE_DIR} from '../src/infrastructure/config.mjs'
import {choices} from '../src/core/state.mjs'
import {conversation} from '../src/core/conversation.mjs'
import {realtimeCap} from '../src/core/runtime.mjs'
import {mobileRuntime} from '../src/tools/mobile/runtime.mjs'
import {fork} from 'node:child_process'
import {once} from 'node:events'
import {lifeCap} from '../src/core/runtime.mjs'
import {attention,rankArticles} from '../src/life/attention.mjs'
import {decisionInput,transition} from '../src/tools/mobile/decision.mjs'
import {screens} from '../src/tools/mobile/screen.mjs'
const dir=()=>mkdtempSync(join(STATE_DIR,'mind-'))
test('current phone progress reaches both conversations and life page, no stale copy after detach',async()=>{
  const c=conversation({dir:dir(),answer:async(q,{system})=>system.includes('新曲推荐')?'shared':'missing'})
  const before=c.voiceRevision()
  c.bindPhone(()=>({active:[{app:'美团',running:true,status:'正在处理'}],recent:[{app:'B站',summary:'新曲推荐',at:Date.now()}],revision:1}))
  assert.notEqual(c.voiceRevision(),before)
  assert.equal(c.snapshot().quiet,true)
  assert.match(c.voiceTurn('接着说'),/新曲推荐/)
  assert.equal(await c.chat('x','刚才看到什么'),'shared')
  assert.ok(c.lifeView().rows.some(x=>x.text==='新曲推荐'))
  c.bindPhone(null)
  assert.doesNotMatch(c.continuity(),/新曲推荐/)
})
test('choice evidence respects corrections, domain boundaries and expiry',()=>{
  const rows=['我想吃汉堡','我想吃汉堡','B站常听钢琴','我不喜欢吃汉堡'].map((user,at)=>({user,at}))
  assert.equal(choices(rows.slice(0,1),'美团','',4).length,0)
  assert.equal(choices(rows.slice(0,2),'美团','',4)[0].count,2)
  assert.deepEqual(choices(rows,'美团','',4),[{item:'汉堡',rating:'避免',count:1}])
  assert.equal(choices(rows,'哔哩哔哩','',4)[0].item,'钢琴')
  assert.deepEqual(choices(rows,'美团','',1e10),[])
})
test('crash is scoped to one page, no replay, replacement accepts only fresh steps',async t=>{
  const workers=[],lost=[]
  const screen=mobileRuntime(dir(),{onFailure:id=>lost.push(id),spawn:()=>{
    const child=fork(new URL('../src/tools/mobile/worker.mjs',import.meta.url),[],{execArgv:[]})
    workers.push(child)
    return child
  }})
  t.after(()=>screen.cancel())
  const plan={app:'美团',goal:'搜附近外卖',query:'附近外卖',readOnly:true}
  const a=screen.start(plan), b=screen.start({app:'小红书',goal:'搜笔记',query:'笔记',readOnly:true})
  const exit=once(workers[0],'exit')
  workers[0].kill()
  await exit
  assert.deepEqual(lost,[a.id])
  const next=cmd=>screen.next({id:cmd.id,step:0,nodes:[{label:'搜索框',ops:['type']}]})
  assert.equal((await next(a)).op,'stop')
  assert.deepEqual(await next(b),{op:'type',id:0,text:'笔记'})
  assert.deepEqual(await next(screen.start(plan)),{op:'type',id:0,text:'附近外卖'})
  assert.equal(workers.length,3)
})
test('voice opens once, independently of personal Feishu and stops cleanly',async()=>{
  let starts=0,closes=0
  const cap=realtimeCap({}, {},()=>null,async()=>({serve(){starts++;return {close(){closes++}}}}))
  await Promise.all([cap.onStart(),cap.onStart()])
  cap.onHeartbeat(Date.now())
  cap.onShutdown()
  assert.deepEqual([starts,closes],[1,1])
})


test('ongoing topics survive restart, advance on distinct evidence and respect mute',()=>{
  const a={id:1,topic:'星星',evidence:'first'}, b={id:2,topic:'海洋'}
  const book={finds:[a,b]}
  const queue=attention(book)
  queue.schedule(a)
  queue.schedule(b)
  assert.deepEqual(attention(structuredClone(book)).topics(),['星星','海洋'])
  const third={id:3,parent:1,topic:'星星',evidence:'second',at:2}
  book.finds.push(third)
  queue.advance(a,third,2)
  assert.deepEqual(queue.topics(),['海洋','星星'])
  b.feedback='mute'
  queue.schedule(b)
  assert.deepEqual(queue.topics(),['星星'])
  const articles=Array.from({length:8},(_,i)=>({title:i===7?'星星':'天空',summary:''}))
  assert.equal(rankArticles(articles,a,[],text=>new Set(text.split(' ')))[0],articles[7])
})
test('life heartbeat avoids overlapping reviews and keeps reading after a review failure',async()=>{
  const seen=[]
  const life=lifeCap({reflect(){seen.push('review');throw Error()},explore(){seen.push('read')}})
  life.onHeartbeat(1)
  life.onHeartbeat(2)
  await Promise.all(life.inflight())
  life.onShutdown()
  life.onHeartbeat(200000)
  assert.deepEqual(seen,['review','read'])
})
test('step projection bounds history without losing attempted actions or mutating the local trace',()=>{
  const input={nodes:[],allowed:[['tap',3,'入口']],history:[{op:'cart'},...Array(9).fill({op:'scroll'})]}
  const wire=decisionInput(input)
  assert.equal(wire.history.length,5)
  assert.deepEqual(wire.attemptedActions,['cart'])
  assert.equal(wire.completed,undefined)
  assert.deepEqual(wire.allowed,[['tap',3]])
  assert.equal(input.history.length,10)
  assert.match(transition({state:'a',expected:'菜单'},'b',[{label:'菜单'}]),/已出现/)
  assert.match(transition({state:'a'},'a',[]),/避免重复/)
})
test('only a complete preference quote reaches the matching app and forgetting removes it',async()=>{
  const root=dir(),user='我平常最喜欢吃楼下的牛肉面'
  const c=conversation({dir:root,answer:async()=>'好',parse:async()=>({notes:[{n:1,quote:user,choice:'food'}]})})
  await c.chat('1',user)
  await c.reflect(Date.now())
  assert.equal(c.choices('美团','外卖')[0].quote,user)
  assert.deepEqual(c.choices('小红书','新闻'),[])
  await c.chat('2','忘记 #1')
  assert.deepEqual(c.choices('美团','外卖'),[])
})

test('new apps can use a semantic search term but the model cannot invent one',async()=>{
  const screen=screens(async()=>({app:'示例阅读',query:'星云'}))
  const plan=await screen.plan('帮我在示例阅读搜一下星云')
  assert.equal(plan.readOnly,true)
  assert.equal((await screen.plan('帮我在示例阅读搜一下月亮')).query,undefined)
  assert.equal((await screen.plan('搜一下星云然后打开')).query,undefined)
  const {id}=screen.start(plan)
  assert.equal((await screen.next({id,step:0,nodes:[{label:'搜索框',ops:['type']}]})).text,'星云')
  screen.cancel()
})

test('spawn failure settles planner and reports page failure without killing the caller',async()=>{
  const lost=[]
  const runtime=mobileRuntime(dir(),{spawn(){throw Error('unavailable')},onFailure:id=>lost.push(id)})
  assert.equal(await runtime.plan('查一下'),null)
  const {id}=runtime.start({app:'美团',goal:'附近外卖'})
  assert.equal((await runtime.next({id,step:0,nodes:[]})).op,'stop')
  assert.ok(lost.includes(id))
})
