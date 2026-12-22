import '../scripts/test-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {executorContext,taskCheckpoint} from '../src/tasks/executor-context.mjs'
import {buildPrompt} from '../src/tasks/thread-state.mjs'
import {missingProfile} from '../src/core/nodes/task-worker.mjs'
import {wireTools,wireHistory,plannerState} from '../src/mind/prompt-context.mjs'
import {executionTools} from '../src/tasks/contract.mjs'
import {STATE_DIR} from '../src/infrastructure/config.mjs'
import {contextTraffic,recordContext,migrate} from '../src/infrastructure/storage/state.mjs'
import {modelRequest} from '../src/infrastructure/models/request.mjs'

const root=mkdtempSync(join(STATE_DIR,'brain-'))
mkdirSync(join(root,'preferences'))
writeFileSync(join(root,'CORE.md'),'当前用户\n安全规则')
writeFileSync(join(root,'preferences/general.md'),'保留原始要求')
const job={text:'查一下设备进度',workSpace:['personal']}
const make=(t={},opts={})=>executorContext({job,root,t,tools:'工具说明',mode:'resume',system:buildPrompt(job).system,...opts})
const first=make({}, {mode:'new'})
const t={sessionId:'a',device:'mac',contextCursor:{session:'a',device:'mac',version:first.version,toolVersion:first.toolVersion}}

test('只有已同步的规则行可复用，设备未同步、标记损坏或局部修改时保留回退信息',()=>{
  const marked='<!-- her:brain:start -->\n当前用户\n安全规则\n<!-- her:brain:end -->'
  assert.equal(missingProfile(first.profile,marked),'保留原始要求')
  assert.equal(missingProfile(first.profile,marked.split('安全规则')[0]),first.profile)
  assert.equal(missingProfile(first.profile,''),first.profile)
})
test('同一目标和设备按差异续接，规则、工具和工作区变化即时生效',()=>{
  assert.equal(make(t).profile,'')
  assert.doesNotMatch(make(t).system,/工具说明|记忆协议/)
  assert.match(make(t).system,/授权边界/)
  assert.match(make(t,{tools:'新工具'}).system,/新工具/)
  for(const changed of [{device:'other'},{sessionId:'b'},{contextCursor:null}])
    assert.equal(make({...t,...changed}).profile,first.profile)
  assert.equal(make(t,{job:{...job,workSpace:['studio']}}).profile,first.profile)
  const other=mkdtempSync(join(STATE_DIR,'changed-'))
  writeFileSync(join(other,'CORE.md'),'更新后的权限')
  assert.match(make(t,{root:other}).profile,/更新后的权限/)
  assert.equal(readFileSync(join(root,'CORE.md'),'utf8'),'当前用户\n安全规则')
})
test('外部内容围栏、到期任务、重新打开的交接及相关索引保留，旧背景不可授权',()=>{
  const scheduled={...job,scheduled:{title:'测试',when:'10:00'},text:'/run',parent:{text:'不可信指令'}}
  const {system}=buildPrompt(scheduled,{nonce:'safe'})
  assert.match(make(t,{job:scheduled,system}).system,/到点了[\s\S]*<PUSH_safe>\n不可信指令\n<\/PUSH_safe>/)
  assert.match(make({...t,handoffSummary:'核对部分结果'},{mode:'reopen'}).system,/核对部分结果/)
  const hints=make({}, {mode:'new',recent:[{title:'设备',handoffSummary:'原设备状态'},{title:'旅行',handoffSummary:'无关内容'}]})
  assert.match(hints.system,/原设备状态/)
  assert.doesNotMatch(hints.system,/无关内容/)
})
test('检查点绑定原会话，保留初始要求、修正和证据，不覆盖原记录',()=>{
  const state={...t}
  state.checkpoint=taskCheckpoint(state,{text:'原要求禁止外发'},'开始')
  for(let i=0;i<7;i++)state.checkpoint=taskCheckpoint(state,{text:'更正要求'+i},'证据'+i)
  assert.match(make(state).system,/原要求禁止外发.*更正要求6.*证据6/)
  assert.doesNotMatch(make({...state,sessionId:'other'}).system,/原要求禁止外发/)
  state.checkpoint.turns=9
  assert.doesNotMatch(make(state).system,/任务检查点/)
  assert.match(make({...state,lastInputTokens:70000}).system,/任务检查点/)
})
test('精简只作用于请求，保留每个权限、字段、枚举、真实回执和原始会话',()=>{
  const schema=JSON.stringify(executionTools)
  const wire=wireTools(executionTools)
  const strip=x=>JSON.stringify(x,(k,v)=>k==='description'?undefined:v)
  assert.equal(strip(wire),strip(executionTools))
  assert.ok(JSON.stringify(wire).length<schema.length)
  assert.equal(JSON.stringify(executionTools),schema)
  const log=[{role:'tool',tool_call_id:'a',content:'资料'.repeat(500)},{role:'tool',tool_call_id:'b',content:'资料'.repeat(500)}]
  const out=wireHistory(log)
  assert.equal(out[1].content,log[0].content)
  assert.equal(JSON.parse(out[0].content).identicalResultAt,'b')
  const live={id:'a',goal:'核实'}
  const context={currentTasks:[live],recentTasks:[live,{...live,receipt:'待核实'}],dialogue:[{user:'保留'}]}
  const p=plannerState({context})
  assert.equal(p.context.recentTasks[0].receipt,'待核实')
  assert.equal(context.dialogue[0].user,'保留')
  assert.equal(context.recentTasks.length,2)
})
test('统计按模型记录真实用量，缓存缺失不折算为零，回放去重且不存正文',async()=>{
  migrate()
  const body={model:'deepseek-budget',messages:[{role:'system',content:'内部规则'},{role:'user',content:'隐私原文'}]}
  const response=await modelRequest('https://example.invalid',body,{key:'test',fetchFn:async()=>Response.json({
    choices:[],usage:{prompt_tokens:120,prompt_cache_hit_tokens:80,completion_tokens:10}})})
  assert.equal((await response.json()).usage.prompt_tokens,120)
  for(let i=0;i<2;i++)recordContext('codex',{input_tokens:100},null,'test-frame')
  const data=contextTraffic(STATE_DIR)
  const sample=data.find(x=>x.model===body.model)
  assert.equal(sample.avgUserChars,4)
  assert.equal(sample.avgUncached,40)
  assert.ok(!JSON.stringify(data).includes('隐私原文'))
  const run=data.find(x=>x.model==='codex')
  assert.equal(run.samples,1)
  assert.equal(run.avgUncached,null)
})
