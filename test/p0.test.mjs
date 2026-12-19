import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {STATE_DIR} from '../src/infrastructure/config.mjs'
import {migrate,historyTail,appendHistory} from '../src/infrastructure/storage/state.mjs'
import {writeFileAtomic,readJSON} from '../src/infrastructure/util.mjs'
import {agentRuntime,reliability} from '../src/tasks/runtime.mjs'
import {taskHub} from '../src/tasks/hub.mjs'
import {voiceMind} from '../src/mind/dialogue.mjs'
import {taskText} from '../src/mind/text.mjs'
import {goalStatus} from '../src/tasks/goals.mjs'
import {mobileDialogue} from '../src/tools/mobile/dialogue.mjs'

const base={goal:'查未读',context:''}
const first={...base,tool:'work',operation:'start',workSpace:['alpha'],goal:'核对报告'}
const second={...base,tool:'folo',operation:'unread.count'}
const list=[first,second]
const calls=list.map(({tool,...params},i)=>({id:String(i),type:'function',function:{name:tool,arguments:JSON.stringify(params)}}))
function think(message={tool_calls:calls}){
  return voiceMind({key:async()=>'test',models:['deepseek-flash'],request:async()=>Response.json({choices:[{message}]})})
}
function setup(file){
  const agent=agentRuntime({file}),started=[],release=Promise.withResolvers()
  const core={watch:p=>p,jobs:{draft:async key=>{
    started.push(key)
    await release.promise
    return {id:'work:77',runId:77,literal:'工作已派发'}
  }},recent:()=>null,snapshot:()=>({active:[],recent:[]})}
  const memory={agent,voiceSubmit(){},voiceMind:think()}
  const hub=taskHub({core,memory,clients:{folo:async()=>{started.push('read');return {count:4}}}})
  return {agent,hub,memory,core,started,release}
}
test('事务回滚、重入迁移、从 SQLite 读取历史和回执',()=>{
  const root=fs.mkdtempSync(path.join(STATE_DIR,'migration-'))
  const file=path.join(root,'private/runtime.json'),chat=path.join(root,'private/conversation.jsonl')
  fs.mkdirSync(path.dirname(file))
  fs.writeFileSync(file,'[]')
  fs.writeFileSync(chat,'{"at":1}\ninvalid')
  assert.throws(()=>migrate(root))
  fs.writeFileSync(chat,'{"at":1}\n')
  assert.deepEqual(migrate(STATE_DIR,root),{documents:1,lines:1})
  assert.deepEqual(migrate(),{current:true})
  const dest=path.join(STATE_DIR,'private')
  fs.mkdirSync(dest,{recursive:true})
  const history=path.join(dest,'conversation.jsonl')
  appendHistory(history,'{"at":2}\n',{mode:0o600})
  assert.deepEqual(historyTail(history,10),['{"at":1}','{"at":2}'])
  const ledger=path.join(dest,'runtime.json')
  const record={at:1,goalId:'one',status:'completed',tool:'work'}
  writeFileAtomic(ledger,JSON.stringify([record]),0o600)
  fs.writeFileSync(ledger,'[]')
  assert.deepEqual(readJSON(ledger,[]),[record])
  assert.throws(()=>writeFileAtomic(ledger,'{}'))
  const db=new DatabaseSync(path.join(STATE_DIR,'storage/companion.sqlite'),{readOnly:true})
  assert.equal(db.prepare('SELECT count(*) n FROM steps').get().n,1)
  writeFileAtomic(ledger,JSON.stringify([{...record,goalId:'other'},record]),0o600)
  writeFileAtomic(ledger,JSON.stringify([record]),0o600)
  assert.equal(db.prepare('SELECT count(*) n FROM events WHERE goal=?').get('one').n,1)
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok')
  db.close()
})
test('并行工作与 FOLO，先到的结果不能代替其余验收，重启拒绝再次派发',async()=>{
  const file=path.join(STATE_DIR,'private/runtime.json')
  const {hub,agent,started,release}=setup(file)
  const run=hub.turn({key:'parallel',utterance:'核对报告，顺便查未读'})
  const result=run.parallel(list)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(started.length,2)
  release.resolve()
  const receipt=await result
  assert.match(receipt.literal,/4/)
  const rows=agent.snapshot()
  assert.equal(rows.length,2)
  assert.equal(new Set(rows.map(x=>x.stepId)).size,2)
  assert.equal(goalStatus(rows),'pending')
  const restored=setup(file)
  await assert.rejects(restored.hub.turn({key:'parallel'}).parallel(list))
  assert.equal(restored.started.length,0)
  restored.agent.settle('work',77,'failed')
  assert.equal(goalStatus(restored.agent.snapshot()),'partial')
  assert.equal(reliability(restored.agent.snapshot()).completed,0)
})
test('判断覆盖所有目标，残缺的任务清单与末步成功均不得通过',()=>{
  const done={goalId:'a',tool:'observe',status:'completed',operation:'get'}
  assert.equal(reliability([{...done,tool:'work',status:'failed'},done]).completed,0)
  assert.equal(goalStatus([{...done,stepId:'a',required:['a','b']}]),'partial')
  assert.equal(goalStatus([done,done]),'completed')
})
test('文字和语音使用同一批量工具协议，拒绝同应用冲突和额外权限',async()=>{
  const {hub,memory,core,release,started}=setup()
  release.resolve()
  const result=await taskText(hub,memory,core)({key:'text',user:'核对报告并查未读',history:[]})
  assert.match(result.taskReply,/4/)
  assert.equal(started.length,2)
  const plan=think({tool_calls:[{function:{name:'parallel',arguments:JSON.stringify({tasks:list.map(x=>JSON.stringify(x))})}}]})
  const agent=mobileDialogue(null,{think:plan})
  const selection=await agent.resolve('查未读并核对报告',{read:{execute(){},runtime:{},query(){}},signal:new AbortController().signal})
  assert.deepEqual(selection.executions.map(x=>x.tool),['work','folo'])
  const run=hub.turn({key:'other'})
  const mobile={...base,tool:'mobile',operation:'start',app:'微信'}
  await assert.rejects(run.parallel([mobile,{...mobile,app:'WeChat'}]))
  await assert.rejects(run.parallel([first,{...second,operation:'entries.markRead'}]))
  assert.equal(started.length,2)
})

test('对话预算跨模型轮次共用，HTTP 监测只保留按日汇总',async()=>{
  const {dialogueRoute}=await import('../src/infrastructure/models/gateway.mjs')
  const {modelTraffic}=await import('../src/infrastructure/storage/state.mjs')
  let calls=0
  const route=dialogueRoute({models:['deepseek-test'],key:async()=>'test',request:async()=>{
    calls++
    return Response.json({choices:[{message:{content:'secret'}}]})
  }})
  for(let i=0;i<8;i++)await route.generate([],[])
  await assert.rejects(route.generate([],[]),/budget/)
  assert.equal(calls,8)
  const counts=modelTraffic(STATE_DIR).filter(x=>x.model==='deepseek-test')
  assert.equal(counts.reduce((n,x)=>n+x.calls,0),8)
  assert.ok(!JSON.stringify(counts).includes('secret'))
})

test('验收原始委派，两个子项都有回执也不能掩盖第三项遗漏',async()=>{
  const {agent,memory,core,release}=setup()
  const original='核对报告、查未读，还要看日历'
  const hub=taskHub({memory,core,clients:{folo:async()=>({count:4})},
    checkCoverage:async(goal,requests)=>goal===original&&requests.length===2?'partial':'completed'})
  release.resolve()
  const receipt=await hub.turn({key:'incomplete',utterance:original}).parallel(list)
  agent.settle('work',77,'completed')
  assert.equal(receipt.coverage,'partial')
  assert.ok(agent.snapshot().every(x=>x.status==='completed'))
  assert.equal(goalStatus(agent.snapshot()),'partial')
  assert.equal(reliability(agent.snapshot()).completed,0)
  assert.ok(!JSON.stringify(agent.snapshot()).includes(original))
})
