import '../scripts/test-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync,mkdtempSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {topicIndex} from '../src/memory/topics.mjs'
import {thread} from '../src/core/thread.mjs'
import {agentRuntime,reliability} from '../src/tasks/runtime.mjs'
import {taskHub} from '../src/tasks/hub.mjs'
import {planTurn} from '../src/mind/planner.mjs'
import {conversationalMind} from '../src/mind/dialogue.mjs'
import {mobileDialogue} from '../src/tools/mobile/dialogue.mjs'
import {fieldMetrics} from '../src/core/evaluation.mjs'
import {resultStore} from '../src/tasks/results.mjs'
const temp=()=>join(mkdtempSync(join(tmpdir(),'ongoing-')),'data.json')
const read={tool:'folo',operation:'unread.count',goal:'查未读',context:''}
const search={...read,operation:'entries.search',query:'测试关键词'}
const second={...read,tool:'feishu',operation:'calendar.list',workSpace:['alpha']}
test('跨长对话、重启和改口返回原话题，删除与排除的原话不会出现在话题索引',async()=>{
  const file=temp(),now=86400000
  let rows=['选周一','海边骑行','改到周二','先聊电影'].map((user,i)=>({user,id:String(i),at:i,reply:'知道了'}))
  const index=judge=>topicIndex({file,rows:()=>rows,now:()=>now,judge})
  const memory=index(async()=>[{i:0,kind:'decision'},{i:1,kind:'context'},
    {i:2,kind:'correction',parent:0,replaces:0},{i:3,kind:'question'}])
  await memory.refresh()
  assert.doesNotMatch(readFileSync(file,'utf8'),/周一|周二|骑行/)
  rows.push(...Array.from({length:36},(_,i)=>({id:String(i+5),at:now-50+i,user:'另外一个话题',reply:'聊聊'})))
  const reopened=index(assert.fail)
  const display=()=>JSON.stringify(thread({rows,now,...reopened.project(rows)}))
  assert.match(display(),/周二/)
  assert.doesNotMatch(display(),/周一/)
  assert.match(display(),/骑行/)
  rows=rows.filter(x=>x.id!=='1')
  assert.doesNotMatch(display(),/骑行/)
  rows[1]={...rows[1],user:'改到周三'}
  assert.doesNotMatch(display(),/周二/)
})
test('后台归纳只允许引用本批有效轮次，遗忘期间返回的旧索引丢弃',async()=>{
  let rows=[{id:'a',at:10,user:'一个目标',reply:'知道了'}]
  const m=topicIndex({file:temp(),rows:()=>rows,now:()=>20,judge:async()=>{rows=[];return [{i:0,kind:'decision'}]}})
  await m.refresh()
  assert.deepEqual(m.project(rows),{})
})
test('收到只读检查意图立即释放通话，慢规划和查询可独立完成',async()=>{
  const gate=Promise.withResolvers()
  const think=conversationalMind({key:async()=>'test',request:async()=>Response.json({choices:[{message:{
    tool_calls:[{function:{name:'inspect',arguments:JSON.stringify({goal:'核对进度'})}}]}}]})},async()=>gate.promise)
  const t={abort:new AbortController(),user:'现在进展怎么样？'}
  const plan=await planTurn({think,agent:mobileDialogue(assert.fail,{think}),t,execute:assert.fail,observed:[],context:{}})
  assert.equal(plan.isolatedRead,true)
  gate.resolve({answer:'已核对'})
  assert.equal((await plan.resolution).answer,'已核对')
})
test('同一服务内可恢复带条件的查询，不把搜索词、正文或跨范围内容带入账本',async()=>{
  let clock=10,epoch=0
  const file=temp(),agent=agentRuntime({file,now:()=>clock,epoch:()=>epoch})
  agent.session('a').run({...search,workSpace:['personal']},{},()=>({status:'failed',error:{code:'offline'}}))
  clock+=6000
  await agent.recover((r,env)=>{
    assert.equal(r.query,search.query)
    return env.session.run(r,env,()=>({status:'completed',data:{items:[{title:'新的标题',text:'不能持久化'}]}}))
  })
  assert.equal(agent.receipts()[0].titles[0],'新的标题')
  assert.doesNotMatch(readFileSync(file,'utf8'),/测试关键词|新的标题|不能持久化/)
  agent.session('b').run(second,{},()=>({status:'completed',data:{items:[{title:'工作标题'}]}}))
  assert.doesNotMatch(JSON.stringify(agent.receipts()),/工作标题/)
  epoch++
  assert.deepEqual(agent.receipts(),[])
})
test('超时的恢复不会拦住后续恢复，过期成功回执不覆盖新一轮',async()=>{
  let now=0
  const agent=agentRuntime({now:()=>now})
  agent.session('a').run(read,{},()=>({status:'failed',error:{code:'offline'}}))
  now=6000
  const gate=Promise.withResolvers(),hold=setTimeout(()=>{},1000)
  try{
    await agent.recover((r,env)=>env.session.run(r,env,()=>gate.promise),{timeoutMs:10})
    assert.equal(agent.snapshot()[0].status,'pending')
    now+=21000
    await agent.recover((r,env)=>env.session.run(r,env,()=>({status:'completed',data:{count:7}})))
    gate.resolve({status:'completed',data:{count:91}})
    await new Promise(resolve=>setImmediate(resolve))
    assert.equal(agent.snapshot()[0].resultCount,7)
  }finally{clearTimeout(hold)}
})
test('并行计划完整不等于结果通过，证据不足不能宣告完成',async()=>{
  for(const status of ['completed','partial','failed','unverified']){
    const agent=agentRuntime()
    const hub=taskHub({memory:{agent},clients:{folo:async()=>({count:3}),feishu:{read:async()=>({data:{items:[]}})}},
      checkCoverage:async()=>'completed',checkResults:async({goal,brief})=>{
        assert.equal(goal,'同时查两项')
        assert.match(brief,/count/)
        return status
      }})
    const r=await hub.turn({key:'group',utterance:'同时查两项'}).parallel([read,second])
    assert.equal(r.acceptance,status)
    assert.equal(reliability(agent.snapshot()).completed,status==='completed'?1:0)
  }
})
test('统计只计算有比较依据的路径，手机起播按发布隔离和去重',async()=>{
  const store=resultStore(),trace=store.begin(read,(_,name)=>name==='b'?.9:.2)
  assert.equal(await trace.choose({a:assert.fail,b:async()=>3}),3)
  assert.equal(trace.finish({data:{count:3}}).meta.adapterAdvice,'matched')
  const events=[{kind:'audible',at:2,ms:3500},{kind:'audible',at:20,ms:750},{kind:'first',at:23,ms:250}]
  const run={at:10}
  run.field=fieldMetrics(run,events,[])
  assert.deepEqual(fieldMetrics(run,events,[]).voice,{total:1,p50:750,p90:750,fast:1})
})
test('并行只读目标挂断和重启后按原始要求补验，核查本身不会重发操作',async()=>{
  let now=1000
  const file=temp(),boot=()=>agentRuntime({file,now:()=>now})
  const agent=boot(),original='查日程和未读数',notes=new Map()
  const hub=taskHub({memory:{agent,taskDialog:{remember:(id,text)=>notes.set(id,text)}},
    clients:{folo:async()=>({count:3}),feishu:{read:async()=>{throw Error('offline')}}},
    checkCoverage:async()=>'completed',checkResults:assert.fail})
  await hub.turn({key:'two',utterance:original}).parallel([read,second])
  now+=6000
  const restored=boot()
  const next=taskHub({memory:{agent:restored},clients:{folo:assert.fail,feishu:{read:async()=>({data:{items:[]}})}}})
  assert.equal(await restored.recover(next.execute),1)
  assert.equal(reliability(restored.snapshot()).completed,0)
  now+=31000
  let calls=0
  const check=async({goal,brief})=>{
    calls++
    assert.equal(goal,original)
    assert.match(brief,/returnedRecords/)
    return 'completed'
  }
  await Promise.all([restored.auditReads(id=>notes.get(id),check),restored.auditReads(id=>notes.get(id),check)])
  assert.equal(calls,1)
  assert.equal(reliability(boot().snapshot()).recovered,1)
})
