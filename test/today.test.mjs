import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {homeView} from '../src/core/home.mjs'
import {thread} from '../src/core/thread.mjs'
import {companion} from '../src/memory/companion.mjs'
import {planner} from '../src/tools/mobile/planner.mjs'
import {reviewWork} from '../src/mind/evaluator.mjs'
import {conversationalMind} from '../src/mind/dialogue.mjs'

test('近似结果区分硬条件与偏好，不能凭空通过验收',async()=>{
  const plan=planner(async()=>({criteria:['无糖'],preferences:['约300克',false]}),{goal:'找无糖面包三百克',diagnostic:true})
  const frame={nodes:[],allowed:[],history:[]}
  await plan.prepare(frame)
  assert.deepEqual(frame.plan.criteria,['无糖'])
  assert.deepEqual(frame.plan.preferences,['约300克'])
  const judge=async content=>reviewWork({goal:'找无糖面包三百克',brief:'无糖310克',explain:true},
    {key:async()=>'test',request:async()=>Response.json({choices:[{message:{content:JSON.stringify(content)}}]})})
  const decision={status:'completed',match:'alternative',reason:'无糖，重十克'}
  assert.deepEqual(await judge(decision),decision)
  assert.equal(await judge({...decision,match:'missing'}),'unverified')
  assert.equal(await judge({...decision,reason:''}),'unverified')
  assert.equal((await judge({...decision,status:'partial',match:'missing',reason:'缺成分表'})).reason,'缺成分表')
})

test('多项任务分歧时不猜，核对对象时不提供第一次的推断',async()=>{
  const tasks=['a','b'].map(id=>({id,tool:'plan',title:id,state:'running'}))
  const call=(name,args)=>({tool_calls:[{function:{name,arguments:JSON.stringify(args)}}]})
  for(const target of ['a','b','unclear']){
    let calls=0
    const mind=conversationalMind({key:async()=>'test',models:['deepseek-flash'],request:async(_,init)=>{
      const input=JSON.parse(init.body)
      if(calls++)assert.ok(!JSON.stringify(input).includes('第一轮推测'))
      return Response.json({choices:[{message:calls===1?call('revise',{target:'a',goal:'第一轮推测',operation:'pause'}):call('resolve',{target})}]})
    }})
    const d=await mind({utterance:'暂停其中一个',context:{currentTasks:tasks}},{})
    assert.equal(calls,2)
    assert.equal(!!d.execution,target==='a')
  }
})
test('跨天保留上次选项，撤回和未播完的回答不能补回',()=>{
  const now=Date.now(),a={id:'a',user:'怎么选？',reply:'甲'.repeat(160)+'第二项乙',at:now-86400000}
  const rows=[a,{...a,id:'b',reply:'未完',partial:true,at:a.at+1}]
  assert.match(thread({rows,now}).previousSession.reply,/第二项乙/)
  assert.equal(thread({rows,now,superseded:new Set(['a'])}).previousSession,undefined)
})
test('共同经历和观点由原始来源生成，撤回后消失',()=>{
  const journal={entries:[{id:'a',user:'一起去哪',thought:'讨论出行',at:1},{id:'b',user:'去郊外',related:'a',thought:'一起定计划',at:2}]}
  const curiosity={finds:[{topic:'阅读',id:1,thought:'先看方法',at:1},{id:2,parent:1,topic:'阅读',source:'原文',fact:'数据更新',at:2,change:'关注结论'}]}
  const db={journal,curiosity,notes:[]},c=companion(db,3)
  assert.equal(c.together.then,'讨论出行')
  assert.equal(c.reading.before,'先看方法')
  db.superseded=['a']
  curiosity.paused=true
  assert.deepEqual(companion(db,3),{})
  db.superseded=[]
  curiosity.paused=false
  curiosity.finds[1].feedback='mute'
  journal.entries.shift()
  assert.deepEqual(companion(db,3),{})
})
test('首页只投影可进入的卡片，旧失败不长期占用首屏，不暴露执行正文',()=>{
  const now=Date.now(),items=[{id:'x',group:'attention',at:now-90000000},
    {id:'y',group:'running',title:'整理报告',body:'隐藏正文'},{id:'z',group:'running',readOnly:true}]
  const h=homeView({now,counts:{running:2}},items,[],{},true,Boolean,{at:now,user:'昨晚的选项'})
  assert.equal(h.running.id,'y')
  assert.equal(h.running.count,1)
  assert.ok(!h.attention)
  assert.doesNotMatch(JSON.stringify(h),/隐藏正文/)
})
