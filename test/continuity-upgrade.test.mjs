import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync} from 'node:fs'
import {join} from 'node:path'
import {STATE_DIR} from '../src/infrastructure/config.mjs'
import {conversation} from '../src/core/conversation.mjs'
import {activity} from '../src/life/activity.mjs'
import {continuity} from '../src/core/events.mjs'
import {agentRuntime} from '../src/tasks/runtime.mjs'
import {taskStore} from '../src/tasks/store.mjs'
import {lessons} from '../src/tasks/experience.mjs'
import {cameraChannel} from '../src/tools/vision/camera.mjs'
import {serveHistory} from '../src/channels/app/history.mjs'
import {Readable} from 'node:stream'
const now=Date.parse('2026-12-18T15:00:00+08:00')
const temp=()=>mkdtempSync(join(STATE_DIR,'life-'))
test('暂停消息仍可记录意愿和相处方式，跨入口引用，遗忘撤下时间线与检索',async()=>{
  const dir=temp()
  const m=conversation({dir,root:dir,clock:()=>now,companionState:()=>({paused:true}),
    answer:async()=>'好的',parse:async q=>{
      const {messages}=JSON.parse(q)
      return {notes:messages.map(({text},i)=>({quote:text,n:i+1,kind:i?'relationship':'intention'}))}
    }})
  await m.chat('a','我想有一天去看北极光')
  await m.chat('b','我喜欢慢慢聊完再听建议')
  await m.reflect(now)
  const board=m.lifeView()
  assert.equal(board.home.paused,true)
  assert.equal(m.agenda().length,0)
  assert.match(m.voiceTurn('我们聊聊'),/相处方式/)
  assert.ok(board.timeline.some(x=>x.group==='未来意愿'))
  const note=board.rows.find(x=>x.id&&x.text.includes('北极光'))
  assert.ok((await m.localRecall('北极光')).length)
  assert.equal(m.editNote({id:note.id,token:note.token,action:'forget'}),200)
  assert.ok(!m.lifeView().timeline.some(x=>x.text.includes('北极光')))
  assert.equal((await m.localRecall('北极光')).length,0)
})
test('设备状态按来源取最近一次，过期、暂停或未来的采样不进入对话',()=>{
  const db={},daily=activity(db,()=>{})
  const stream=continuity(db,daily)
  daily.record('手机','亮屏',now-120000)
  daily.record('手机','锁屏',now-60000)
  daily.record('Mac','开发',now-1200000)
  daily.record('Mac','阅读',now+60000)
  assert.deepEqual(stream.activity(now).map(x=>x.text),['手机 · 锁屏'])
  db.activity.paused=true
  assert.deepEqual(stream.activity(now),[])
})
test('跨工具经验只在相同目标和范围内复用，不暴露参数或鼓励重复写入',()=>{
  const row={tool:'feed',operation:'list',workSpace:['personal'],goalId:'private',status:'failed',goal:'不可外传'}
  const b={...row,tool:'web',status:'completed'}
  const c={...b,operation:'read'}
  const out=lessons([row,b,c,{...b,operation:'send',effect:true},{...b,workSpace:['alpha']}])
  assert.equal(out.find(x=>x.path==='feed/list/personal').recoveredWith['web/list/personal'],1)
  assert.equal(out.find(x=>x.path==='web/list/personal').followedBy['web/read/personal'],1)
  assert.doesNotMatch(JSON.stringify(out),/private|不可外传/)
  assert.equal(lessons([row,b],{private:'wrong'})[0].recoveredWith,undefined)
})
test('同一任务恢复时仅接受匹配轮次的真实回执，重复核对只保存一次',()=>{
  const data=[{executor:'work',runId:12,taskId:'work:4',status:'pending'}]
  let saves=0
  const store=taskStore({rows:()=>data,save:()=>saves++,now:()=>now})
  const job={id:12,root:4,state:'delivered',messageId:'ok'}
  store.reconcileWork([{...job,id:13}])
  store.reconcileWork([{...job,root:5}])
  assert.equal(saves,0)
  store.reconcileWork([{...job,messageId:null}])
  assert.equal(data[0].status,'unverified')
  store.reconcileWork([job])
  store.reconcileWork([job])
  assert.equal(saves,2)
  assert.equal(data[0].status,'completed')
})
test('空闲检查不写入台账，真实更新跨重启保留',async()=>{
  const file=join(temp(),'ledger.json')
  const runtime=agentRuntime({file})
  const r={tool:'life',operation:'think'}
  const idle=runtime.session().run(r,{},async()=>({state:'idle'}))
  runtime.session().run(r,{},()=>({state:'updated'}))
  await idle
  assert.deepEqual(agentRuntime({file}).snapshot().map(x=>x.status),['updated'])
})
test('屏幕授权按通话隔离，连续两帧只传上一次描述，撤销丢弃在途帧',async()=>{
  const sent=[],seen=[]
  const ch=cameraChannel({send:x=>sent.push(x)},()=>{},async(...args)=>{seen.push(args);return '第一行'})
  ch.receive('photo:v1')
  await ch.look('screen','看共享画面',1)
  assert.equal(sent.length,0)
  ch.receive('photo:screen-on')
  for(let i=0;i<2;i++){
    const p=ch.look('screen','看共享画面',1)
    const prefix=sent.at(-1).slice(0,-6)
    ch.receive(prefix+'+'+Buffer.from([255,216,255,1,255,217]).toString('base64'))
    ch.receive(prefix+'end')
    await p
  }
  assert.equal(seen[1][4],'第一行')
  const pending=ch.look('screen','再看一次',1)
  ch.receive('photo:screen-off')
  await pending
  assert.equal(ch.recent(1),undefined)
  assert.equal(seen.length,2)
  assert.equal(sent.at(-1),'photo-cancel')
})
test('首页只返回概览，已配对手机可单独检索，不写入对话',async()=>{
  const dir=temp()
  const memory={lifeView:()=>({home:{active:2},rows:[{text:'隐私'}]}),localRecall:async q=>[{text:q}]}
  async function run(body){
    const req=Readable.from(body?[Buffer.from(JSON.stringify(body))]:[])
    req.url='/life'
    req.method=body?'POST':'GET'
    req.headers={'x-companion-client':'android','x-companion-history':'a'.repeat(64),'content-type':'application/json','x-companion-view':'home'}
    let result
    await serveHistory(req,{writeHead(){return this},end(data){result=JSON.parse(data)}},memory,dir)
    return result
  }
  assert.deepEqual(await run(),{home:{active:2}})
  assert.deepEqual(await run({action:'localSearch',query:'北极光'}),{search:true,rows:[{text:'北极光'}]})
})
test('通话统计在内存即时可见，批量落盘后重启可读',async()=>{
  const {quality}=await import('../src/infrastructure/observability/quality.mjs')
  const dir=temp()
  const q=quality(dir,'quality.json',500)
  q.record('lookup',24)
  q.record('lookup',45)
  assert.match(q.summary(),/记忆检索 2 次/)
  assert.doesNotMatch(quality(dir).summary(),/记忆检索 2 次/)
  q.flush()
  assert.match(quality(dir).summary(),/记忆检索 2 次/)
})
