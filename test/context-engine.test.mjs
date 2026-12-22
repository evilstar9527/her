import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync} from 'node:fs'
import {join} from 'node:path'
import {STATE_DIR} from '../src/infrastructure/config.mjs'
import {conversation} from '../src/core/conversation.mjs'
import {liveRecall,contextEngine} from '../src/core/context.mjs'
import {objectives} from '../src/tasks/goals.mjs'
import {agentRuntime} from '../src/tasks/runtime.mjs'
import {taskHub} from '../src/tasks/hub.mjs'
import {research} from '../src/tasks/research.mjs'
import {lessons} from '../src/tasks/experience.mjs'
import {activity} from '../src/life/activity.mjs'
import {searchPublic} from '../src/tools/reading/search.mjs'
import {voiceMind} from '../src/mind/dialogue.mjs'

const now=Date.parse('2026-12-18T13:30:00+08:00')
const web={tool:'web',operation:'web.search',goal:'公开研究',context:'',query:'open source'}
test('一个目标视图保留来源和编号，工作空间不会拿到个人资料，设备采样会过期',()=>{
  const facts={plans:[{id:'life:1',state:'active',goal:'好奇心'}],notes:[{id:2,text:'听音乐'}],
    reminders:[{id:1,title:'还书',status:'open'}],tasks:[{id:'plan:1',group:'running',workSpace:['personal']},
      {id:'work:3',group:'running',project:['demo-server']}]}
  const daily=activity({},()=>{})
  daily.record('Mac','开发',now)
  let at=now
  const get=contextEngine({memory:{daily,relationships:()=>['私人']},clock:()=>at,
    preferences:()=>[],objectives:(s,id)=>objectives(facts,s,id)})
  assert.deepEqual(get().goals.map(x=>x.id),['follow:1','life:1','note:2','plan:1'])
  assert.equal(get().recentSamples.length,1)
  at+=310000
  assert.equal(get().recentSamples.length,0)
  facts.plans[0].state='retired'
  assert.equal(get({exclude:'plan:1'}).goals.length,2)
  const work=get({workSpace:['alpha']})
  assert.deepEqual(work.goals.map(x=>x.id),['work:3'])
  assert.equal(work.relationship,undefined)
})
test('同一版本共享并发检索，过期和更正后不再用旧结果',async()=>{
  let n=0,at=0,rev=0
  const get=liveRecall({clock:()=>at,version:()=>rev,lookup:async()=>++n})
  const [a,b]=await Promise.all([get('旧话'),get('旧话')])
  assert.equal(a(),1)
  assert.equal(b(),1)
  rev++
  assert.equal(a(),'')
  assert.equal((await get('旧话'))(),2)
  at+=4000
  assert.equal((await get('旧话'))(),3)
})
test('相处方式同义去重，更正后重启只引用新原话',async()=>{
  const dir=mkdtempSync(join(STATE_DIR,'relation-'))
  let batch,at=now
  const start=()=>conversation({dir,clock:()=>at,answer:()=> '好',parse:()=>batch})
  const c=start()
  async function note(quote,extra={},replaced=[]){
    at+=1000
    batch={notes:[{kind:'relationship',quote,n:1,...extra}],replaced}
    await c.chat(String(at),quote)
    await c.reflect(at)
  }
  await note('我喜欢你叫我小舟')
  const id=c.contextFor().relationship[0].id
  await note('我喜欢被你叫小舟',{equivalentTo:id})
  assert.equal(c.contextFor().relationship.length,1)
  await note('现在我喜欢你叫我小星',{},[id])
  assert.deepEqual(start().contextFor().relationship.map(x=>x.quote),['现在我喜欢你叫我小星'])
})
test('只发送经过批准的公开关键词，仓库有结构化指标，拒绝任意目标和敏感查询',async()=>{
  let count=0
  const fetcher=async url=>{
    count++
    assert.equal(url.hostname,'api.github.com')
    assert.equal(url.searchParams.get('q'),web.query)
    return Response.json({items:[{html_url:'https://github.com/a/b',full_name:'a/b',stargazers_count:9},
      {html_url:'file:///etc/passwd',full_name:'x'}]})
  }
  const approve=async()=>true
  const result=await searchPublic({...web,operation:'repositories.search'},{approve,fetcher})
  assert.equal(result.data.items.length,1)
  assert.equal(result.data.items[0].stars,9)
  await assert.rejects(searchPublic(web,{fetcher,approve:async()=>false}),/authorization/)
  await assert.rejects(searchPublic({...web,query:'abc@example.com'},{fetcher,approve}),/authorization/)
  assert.equal(count,1)
})
test('自发研究复用规划器与执行回执，不能根据网络内容调用私人或写入工具',async()=>{
  const agent=agentRuntime()
  const hub=taskHub({memory:{agent},clients:{search:async()=>({data:{items:[
    {title:'公开文章',url:'https://example.org/article',host:'example.org',summary:'公开资料'}]}})}})
  const items=await research({now,execute:hub.execute,id:'life:123',keywords:['opensource'],valid:()=>true,
    decide:async(data,tools)=>{
      assert.deepEqual(tools.map(t=>t.function.name),['web'])
      return {request:data.evidence.length?{tool:'memory',operation:'delete'}:web}
    }})
  assert.equal(items.length,1)
  assert.deepEqual(agent.snapshot().map(x=>x.tool),['web'])
  assert.equal(hub.stateReader.snapshot().items.length,0)
})
test('跨唤醒的恢复按父目标学习，不把其他目标算成重试',()=>{
  const row={goalId:'g',tool:'folo',operation:'entries.search',status:'failed',parentGoal:'one',at:now}
  const ok={goalId:'h',tool:'web',operation:'web.search',status:'completed',parentGoal:'one',at:now+1}
  const read=last=>lessons([row,last]).find(x=>x.path==='folo/entries.search')
  assert.equal(read(ok).recoveredWith['web/web.search'],1)
  assert.equal(read({...ok,parentGoal:'two'}).recoveredWith,undefined)
})
test('从订阅发现线索后跨工具检索，能并行追查，随后只提供只读工具',async()=>{
  const ops=[]
  const run=taskHub({memory:{},clients:{folo:async()=>({count:5}),search:async()=>({data:{items:[]}})}}).turn({})
  let n=0
  const think=voiceMind({models:['deepseek-flash'],key:async()=>'test',request:async(_,o)=>{
    const {tools,messages}=JSON.parse(o.body)
    if(n++)assert.ok(!JSON.stringify(tools).includes('messages.send'))
    const requests=n===1?[{tool:'folo',goal:'核实未读',context:'',operation:'unread.count'}]:
      [web,{...web,operation:'repositories.search'}]
    if(n===3)assert.equal(messages.at(-2).role,'tool')
    const message=n===3?{content:'完成读取'}:{tool_calls:requests.map(({tool,...args},i)=>({
      id:n+'-'+i,type:'function',function:{name:tool,arguments:JSON.stringify(args)}}))}
    return Response.json({choices:[{message}]})
  }})
  const output=await think({utterance:'对照公开资料'},{runtime:run.runtime,query:r=>{ops.push(r.operation);return run(r)}})
  assert.equal(output.answer,'完成读取')
  assert.deepEqual(ops,['unread.count','web.search','repositories.search'])
})

test('同义来源只增强一次，纠正后语音、计划、生活页与重启不再引用旧称呼',async()=>{
  let t=now,batch
  const dir=mkdtempSync(join(STATE_DIR,'shared-evidence-'))
  const open=()=>conversation({dir,clock:()=>t,answer:()=> '好',parse:()=>batch})
  const c=open()
  async function remember(quote,equivalentTo,replaced=[]){
    t+=1000
    const note={kind:'relationship',quote,n:1,equivalentTo}
    batch={notes:[note,note],replaced}
    await c.chat(String(t),quote)
    await c.reflect(t)
  }
  await remember('我喜欢你叫我小舟')
  const id=c.contextFor().relationship[0].id
  await remember('我喜欢被你叫小舟',id)
  assert.equal(open().contextFor({purpose:'plan'}).relationship[0].mentions,2)
  assert.equal(c.lifeView().rows.find(x=>x.id===id).mentions,2)
  await remember('现在我喜欢你叫我小星',undefined,[id])
  const restored=open()
  assert.doesNotMatch(restored.voiceTurn('怎么称呼我'),/小舟/)
  assert.match(restored.voiceTurn('怎么称呼我'),/小星/)
  assert.doesNotMatch(JSON.stringify(restored.contextFor({purpose:'plan'})),/小舟/)
  assert.doesNotMatch(JSON.stringify(restored.lifeView().timeline),/小舟/)
})
test('同一时段按不同日期归纳，暂停与清空立即影响全部投影',()=>{
  const daily=activity({},()=>{})
  const context=contextEngine({memory:{daily,relationships:()=>[]},preferences:()=>[],objectives:()=>[],clock:()=>now})
  for(const days of [3,2,1]){
    for(let i=0;i<5;i++)daily.record('Mac','阅读',now-days*86400000+i*60000)
    if(days>1)assert.deepEqual(context().rhythms,[])
  }
  assert.equal(context().rhythms[0].days,3)
  assert.deepEqual(context().recentSamples,[])
  assert.equal(context({workSpace:['alpha']}).rhythms,undefined)
  daily.control('暂停生活感知')
  assert.deepEqual(context().rhythms,[])
  daily.control('恢复生活感知')
  daily.control('清空生活感知')
  assert.deepEqual(context().rhythms,[])
})
