import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync,mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {STATE_DIR} from '../src/infrastructure/config.mjs'
import {migrate,routeHistory} from '../src/infrastructure/storage/state.mjs'
import {writeFileAtomic} from '../src/infrastructure/util.mjs'
import {lessons} from '../src/tasks/experience.mjs'
import {agentRuntime,reliability} from '../src/tasks/runtime.mjs'
import {taskHub} from '../src/tasks/hub.mjs'
const read={tool:'folo',operation:'unread.count',goal:'查未读',context:''}
const other={...read,tool:'feishu',operation:'calendar.list',workSpace:['alpha']}
const setup=(name)=>{
  let clock=Date.now(),version=0
  const file=join(STATE_DIR,name)
  return {file,start:()=>agentRuntime({file,now:()=>clock,epoch:()=>version}),tick:ms=>clock+=ms,forget:()=>version++}
}
test('并行检查点在执行前完整落盘，重启后只接续未返回的查询，并发唤醒也只续一次',async()=>{
  const {file,start,tick}=setup('parallel.json')
  const agent=start()
  const hub=taskHub({memory:{agent},clients:{folo:async()=>{
    assert.equal(JSON.parse(readFileSync(file)).length,2)
    return {count:3}
  },feishu:{read:()=>new Promise(()=>{})}},checkCoverage:async()=>'completed'})
  void hub.turn({key:'one'}).parallel([read,other])
  await new Promise(resolve=>setImmediate(resolve))
  const recovered=start()
  const rows=recovered.snapshot()
  assert.deepEqual(rows.map(x=>x.status),['completed','pending'])
  tick(6000)
  let n=0
  const next=taskHub({memory:{agent:recovered},clients:{folo:assert.fail,feishu:{read:async r=>{
    n++
    assert.deepEqual(r.workSpace,['alpha'])
    return {data:{items:[]}}
  }}}})
  await Promise.all([recovered.recover(next.execute),recovered.recover(next.execute)])
  assert.equal(n,1)
  const after=start().snapshot()
  assert.deepEqual(after.map(x=>x.stepId),rows.map(x=>x.stepId))
  assert.equal(reliability(after).recovered,1)
  assert.equal(after[1].resumes,1)
})
test('断网退避后恢复，不受挂断影响，权限失败、搜索词、写操作、过期和遗忘不重放',async()=>{
  for(const kind of ['offline','scope','search','write','expired','forgotten']){
    const {start,tick,forget}=setup(kind+'.json')
    const agent=start()
    const hub=taskHub({memory:{agent},clients:{folo:async()=>{throw Error(kind==='scope'?'scope':'offline')}}})
    if(kind==='write')agent.session('send').run({tool:'compose'}, {},()=>new Promise(()=>{}))
    else await hub.turn({key:kind})(kind==='search'?{...read,operation:'entries.search',query:'搜索词'}:read)
    if(kind==='forgotten')forget()
    const restored=start()
    assert.equal(await restored.recover(assert.fail),0)
    tick(kind==='expired'?1000000:6000)
    const next=taskHub({memory:{agent:restored},clients:{folo:async()=>({count:1})}})
    assert.equal(await restored.recover(next.execute),kind==='offline'?1:0)
    if(kind==='offline')assert.equal(restored.snapshot()[0].resultCount,1)
  }
})
test('长期经验跨账本滚动保留，按时间衰减，隔离工作区与记忆代次，避免学习并行假路径',()=>{
  const file=join(STATE_DIR,'private/runtime.json')
  mkdirSync(join(STATE_DIR,'private'),{recursive:true})
  migrate()
  const now=Date.now()
  const a={...read,epoch:1,at:now-60*86400000,stepId:'a',goalId:'one',status:'completed',required:['a','b']}
  const b={...a,stepId:'b',operation:'timeline.list',status:'failed',error:'offline'}
  writeFileAtomic(file,JSON.stringify([a,b]))
  writeFileAtomic(file,'[]')
  const archive=routeHistory(file,1,now)
  assert.equal(archive.length,2)
  assert.ok(!JSON.stringify(archive).includes(read.goal))
  assert.equal(routeHistory(file,2,now).length,0)
  const out=lessons([...archive,{...a,at:now,status:'failed'}],{},now)
  assert.equal(out[0].recentSuccess,20)
  assert.equal(out[1].failures.offline,1)
  assert.equal(lessons([b,a])[0].recoveredWith,undefined)
})
test('模型在派发前修正一次非法批次，保留原始两项范围，接受对象格式',async()=>{
  const {voiceMind}=await import('../src/mind/dialogue.mjs')
  let n=0
  const think=voiceMind({key:async()=>'test',request:async()=>{
    const tasks=[{...read,count:true},n++?other:{...other,workSpace:['alpha','studio']}]
    const message={tool_calls:[{id:'p',type:'function',function:{name:'parallel',arguments:JSON.stringify({tasks})}}]}
    return Response.json({choices:[{message}]})
  }})
  const result=await think({utterance:'查 FOLO 未读和工作飞书日历'},{query:assert.fail,runtime:{}})
  assert.equal(n,2)
  assert.deepEqual(result.executions.map(x=>x.operation),['unread.count','calendar.list'])
})
test('手机自检与未读查询共同验收，挂断后的真实协议回执才算自检完成',async()=>{
  const {companionCore}=await import('../src/core/mobile.mjs')
  const {screens}=await import('../src/tools/mobile/screen.mjs')
  const {randomUUID}=await import('node:crypto')
  const agent=agentRuntime(),memory={agent},core=companionCore(memory,screens())
  const hub=taskHub({memory,core,clients:{folo:async()=>({count:2})},checkCoverage:async()=>'completed'})
  const list=[read,{tool:'selfCheck',operation:'start',goal:'手机自检',context:''}]
  const turn=hub.turn({key:'phone'})
  try{
    await assert.rejects(turn.parallel(list))
    assert.equal(agent.snapshot().length,0)
    const id=randomUUID(),taskId='mobile:'+id
    await turn.parallel(list,{adapters:{selfCheck:()=>{
      core.track(id,{selfCheck:true,taskId,app:'手机自检'})
      return {pending:true,taskId,runId:id}
    }}})
    assert.equal(reliability(agent.snapshot()).completed,0)
    core.event('screen-result:'+id+':手机自检完成，当时已锁屏，电量80%。')
    assert.equal(reliability(agent.snapshot()).completed,1)
  }finally{core.close()}
})

test('不同工具返回或抛出暂时故障均可接续，保留任务、回执引用和恢复记录',async()=>{
  for(const [index,r] of [read,other,{tool:'web',operation:'news.search',goal:'新闻',context:'',workSpace:['personal']}].entries()){
    const {start,tick}=setup('transient-'+index+'.json')
    const agent=start()
    const result=await agent.session('one').run(r,{},async()=>{
      if(index===1)return {status:'failed',error:{code:'offline'}}
      throw Object.assign(Error('私密错误文本'),{code:'ECONNRESET'})
    })
    assert.match(result.literal,/重试/)
    const before=taskHub({memory:{agent},core:{}}).capture().board.tools[0]
    assert.ok(before.retryAt)
    assert.match(before.execution,/网络中断/)
    tick(6000)
    const recovered=start()
    const hub=taskHub({memory:{agent:recovered},core:{},clients:{
      folo:async()=>({count:2}),feishu:{read:async()=>({data:{items:[]}})},
      world:async published=>[{published,summary:'摘要',title:'样例',url:'https://example.org/',source:'测试'}]
    }})
    let id
    await recovered.recover(async(req,env)=>{id=(await hub.execute(req,env)).taskId})
    const after=hub.capture().board.tools[0]
    assert.equal(after.id,before.id)
    assert.equal(id,before.id)
    assert.equal(after.state,'completed',r.tool)
    assert.match(after.execution,/恢复 1 次/)
    assert.doesNotMatch(JSON.stringify(recovered.snapshot()),/私密错误文本/)
  }
})
test('重试预算在发起请求前持久化，崩溃重启也不能无限重放',async()=>{
  const {start,tick,file}=setup('restart-budget.json')
  await start().session('a').run(read,{},()=>({status:'failed',error:{code:'offline'}}))
  for(let n=1;n<=3;n++){
    const a=start()
    tick(61000)
    void a.recover(()=>new Promise(()=>{}))
    await new Promise(resolve=>setImmediate(resolve))
    const [leased]=JSON.parse(readFileSync(file))
    assert.equal(leased.resumes,n)
    assert.equal(leased.status,'executing')
  }
  tick(61000)
  const final=start()
  assert.equal(await final.recover(assert.fail),0)
  assert.equal(final.snapshot()[0].status,'unverified')
})
test('授权变化、取消、未知写入和不可还原的读取不会因网络异常重新派发',async()=>{
  const offline=Object.assign(Error('offline'),{code:'ECONNRESET'})
  for(const [i,r] of [{tool:'example',operation:'write'},{...read,query:'不能续跑'},read].entries()){
    const {start,tick}=setup('no-replay-'+i+'.json')
    const control=new AbortController()
    await assert.rejects(async()=>start().session('a').run(r,{signal:control.signal},async()=>{
      if(i===2)control.abort()
      throw offline
    }))
    tick(61000)
    assert.equal(await start().recover(assert.fail),0)
  }
  const {start,tick,forget}=setup('forget-lease.json')
  const agent=start()
  agent.session('a').run(read,{},()=>({status:'failed',error:{code:'offline'}}))
  tick(6000)
  let calls=0
  const recovery=agent.recover(()=>calls++)
  forget()
  await recovery
  assert.equal(calls,0)
})

test('同一目标的并行步骤没有回执时也分别可见，重启恢复不串任务',async()=>{
  const {start,tick}=setup('branches.json')
  const agent=start()
  const session=agent.session('two')
  const branches=session.batch([read,other])
  for(const [i,r] of [read,other].entries())void session.run(r,{branch:branches[i]},()=>new Promise(()=>{}))
  const ids=a=>taskHub({memory:{agent:a},core:{}}).capture().board.tools.map(x=>x.id).sort()
  const before=ids(agent)
  assert.equal(new Set(before).size,2)
  const recovered=start()
  tick(6000)
  const hub=taskHub({memory:{agent:recovered},core:{},clients:{
    folo:async()=>({count:2}),feishu:{read:async()=>({data:{items:[]}})}
  }})
  await recovered.recover(hub.execute)
  assert.deepEqual(ids(recovered),before)
  assert.ok(recovered.snapshot().every(x=>x.status==='completed'))
})

test('同一查询从执行中到收到结果，任务页、文字上下文和回执共用同一编号',async()=>{
  const {start}=setup('identity.json')
  const agent=start(),gate=Promise.withResolvers()
  const hub=taskHub({memory:{agent},core:{},clients:{folo:()=>gate.promise}})
  const pending=hub.turn({key:'query'})(read)
  const before=hub.capture().board.tools[0]
  gate.resolve({count:5})
  const result=await pending
  assert.equal(result.taskId,before.id)
  const {taskText}=await import('../src/mind/text.mjs')
  let recent
  const respond=taskText(hub,{voiceMind:async input=>{
    recent=input.context.recentTasks
    return {answer:'ok'}
  }},{})
  await respond({user:'刚才结果呢',key:'follow'})
  assert.equal(recent[0].id,before.id)
  assert.equal(recent[0].resultCount,5)
  assert.equal(recent[0].state,'completed')
})
