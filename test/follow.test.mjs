import '../scripts/test-env.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { config } from '../src/infrastructure/config.mjs'
import { follow, activeFollow, readFollow, followCommand } from '../src/life/follow.mjs'
import { activeTools, callTool } from '../src/channels/mcp/brain-server.mjs'
import { runCycle } from '../src/life/initiative/index.mjs'
import { pollFeishu } from '../src/life/perception/sources.mjs'
import { localStamp } from '../src/infrastructure/util.mjs'

const T = Date.parse('2026-12-14T10:00:00+08:00')
const H = 3600000
const stamp = t => localStamp(new Date(t))
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'her-follow-'))
  const file = path.join(root,'follow.json')
  const sent = []
  const deps = { root, followFile:file, cfg:{ ...config.gate, enabled:true }, companionCfg:{ ...config.companion, enabled:true },
    stateFile:path.join(root,'gate.json'), decisionsFile:path.join(root,'log'), feedbackFile:path.join(root,'fb'),
    sources:{ feishu: async () => ({ events:[] }) }, note:async () => {}, companionState:()=>({}),
    sendFeishu:async (_,text)=>{sent.push(text); return ['om_ok']}, recent:()=>'- 项目一已在测试' }
  const cycle = (t=T, noSend=false) => runCycle({now:new Date(t), noSend, deps})
  const args = { action:'add', kind:'promise', title:'查项目一', check:'项目一', at:stamp(T) }
  const add = (extra={}) => follow({...args,...extra},{file,now:T-H})
  return {root,file,sent,deps,cycle,args,add}
}

test('承诺跨重启，重复登记幂等，报告后等待，改期再提醒，确认才完成',async()=>{
  const {add,cycle,file,sent}=setup()
  add();add()
  assert.equal(activeFollow(file).length,1)
  await cycle(T-H/2); await cycle(T,true)
  assert.equal(sent.length,0)
  await cycle(); await cycle(T+H)
  assert.equal(sent.length,1)
  assert.match(sent[0],/项目一已在测试/)
  assert.equal(activeFollow(file)[0].at,T+24*H)
  followCommand(['snooze','1',stamp(T+2*H)],{file,now:T+H})
  await cycle(T+2*H)
  assert.equal(sent.length,2)
  followCommand(['done','1','已解决'],{file})
  assert.equal(activeFollow(file).length,0)
  assert.match(followCommand(['history'],{file}),/已解决/)
})

test('暂停、安静、发送失败退避、恢复、共用限流',async()=>{
  const {add,cycle,deps,sent,file}=setup()
  add(); add({title:'另一件事'})
  deps.companionState=()=>({paused:true}); await cycle()
  deps.companionState=()=>({}); await cycle(T+14*H)
  assert.equal(sent.length,0)
  const send=deps.sendFeishu
  deps.sendFeishu=async()=>{throw Error('offline')}
  await cycle(T+24*H)
  assert.equal(activeFollow(file)[0].status,'open')
  deps.sendFeishu=send
  await cycle(T+24*H+60000);await cycle(T+24*H+120000)
  assert.equal(sent.length,1)
  await cycle(T+25*H)
  assert.equal(sent.length,2)
})

test('PR 只读检查，未合并复查、报告后结案，检查期间可取消',async()=>{
  const {add,cycle,deps,sent,file}=setup()
  assert.throws(()=>add({pr:'-x/repo#1'}))
  add({pr:'org/repo#1'})
  deps.checkPR=async()=> 'OPEN'
  await cycle()
  assert.equal(activeFollow(file)[0].at,T+6*H)
  deps.checkPR=async()=> 'MERGED'
  await cycle(T+6*H)
  assert.match(sent[1],/已合并/)
  assert.equal(readFollow(file).items[0].status,'done')
  add({pr:'org/repo#2'})
  deps.checkPR=async()=>{follow({action:'cancel',id:2},{file});return 'OPEN'}
  await cycle(T+7*H)
  assert.equal(sent.length,2)
})

test('只识别本人明确的引用承诺，过滤敏感消息、模拟运行和重复拉取',async()=>{
  const {file,deps,cycle,sent}=setup()
  const m={id:'a',isMe:true,chatId:'group',time:stamp(T),text:'我看看',replyTo:'x',parent:{text:'导入工具今天能好吗？'}}
  deps.sources.feishu=opts=>pollFeishu({...opts, accounts:[{name:'main'}],fetchAccount:async()=>({mine:[m,{...m,id:'b',sensitive:true},{...m,id:'c',text:'收到'}]})})
  await cycle(T,true)
  assert.equal(activeFollow(file).length,0)
  await cycle();await cycle(T+60000)
  assert.equal(activeFollow(file).length,1)
  await cycle(T+2*H)
  assert.match(sent[0],/导入工具/)
})

test('私聊工具可见性和外部内容的写入确认',()=>{
  const {root,file,args}=setup()
  assert.ok(!activeTools({}).some(t=>t.name==='follow_up'))
  assert.ok(activeTools({HER_SCHEDULE_TOOLS:'1'}).some(t=>t.name==='follow_up'))
  const opts={followFile:file,now:new Date(T-H),env:{HER_CHAT_UNTRUSTED:'1',HER_CHAT_OUTBOX:root}}
  assert.match(callTool('follow_up',args,opts),/确认/)
  assert.equal(activeFollow(file).length,0)
  assert.match(callTool('follow_up',args,{...opts,env:{}}),/Companion 承诺/)
})

test('送达后意外退出，按回执恢复，不重发',async()=>{
  const {add,cycle,file,sent}=setup()
  add()
  const before=fs.readFileSync(file)
  await cycle()
  fs.writeFileSync(file,before)
  await cycle(T+H)
  assert.equal(sent.length,1)
  assert.equal(activeFollow(file)[0].status,'waiting')
})

test('只响应匹配的跟进卡，改期后旧卡失效',async()=>{
  const { followCap }=await import('../src/channels/feishu/caps/follow.mjs')
  const { changeFollow }=await import('../src/life/follow.mjs')
  follow({action:'add',kind:'watch',title:'样例',at:stamp(T)},{now:T-H})
  changeFollow(db=>{db.items[0].cardId='om_x'})
  const cap=followCap({now:()=>T,save(){},async reply(){}})
  const reply=text=>cap.onMessage({text,replyTo:'om_x'},{plain:true})
  assert.equal(await reply('稍后提醒'),'follow')
  assert.equal(activeFollow()[0].at,T+2*H)
  assert.equal(await reply('已完成'),null)
})
