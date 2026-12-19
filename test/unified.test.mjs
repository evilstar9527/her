import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync} from 'node:fs'
import {join} from 'node:path'
import {STATE_DIR} from '../src/infrastructure/config.mjs'
import {taskHub} from '../src/tasks/hub.mjs'
import {taskText} from '../src/mind/text.mjs'
import {conversation} from '../src/core/conversation.mjs'
import {voiceMind} from '../src/mind/dialogue.mjs'
import {feishuTransport} from '../src/tasks/feishu.mjs'
import {request} from '../src/tasks/contract.mjs'

const base={goal:'整理记忆',context:'',workSpace:['personal']}
const note=(operation,args={})=>({...base,tool:'memory',operation,...args})
const core={snapshot:()=>({active:[],recent:[]}),recent:()=>null,watch:p=>p}
const dir=()=>mkdtempSync(join(STATE_DIR,'unified-'))
test('同一目标跨设备读写，版本只存在于本轮，隔离三个工作空间',async()=>{
  const path=dir()
  const open=()=>taskHub({core,memory:conversation({dir:path})})
  const hub=open()
  const turn=(utterance='猫叫团子')=>hub.turn({utterance})
  const value='猫叫团子'
  const first=await turn()(note('put',{value}))
  assert.equal(first.id,'memory:personal:1')
  assert.equal((await turn()(note('put',{value}))).id,first.id)
  const alpha={workSpace:['alpha']}
  await turn()(note('put',{...alpha,value}))
  assert.deepEqual((await turn()(note('get',{workSpace:['studio']}))).items,[])
  const read=await open().turn({utterance:'查记忆'})(note('get',alpha))
  assert.equal(read.context,undefined)
  assert.equal(read.items.length,1)
  assert.equal(read.items[0].version,undefined)
  const old=turn(),edit=turn('改成猫叫豆豆')
  const target=(await old(note('get'))).items[0].id
  assert.equal(target,first.id)
  assert.equal((await turn()(note('delete',{target}))).changed,undefined)
  await edit(note('get'))
  assert.equal((await edit(note('update',{target,value:'猫叫豆豆'}))).id,target)
  assert.equal((await old(note('delete',{target}))).changed,undefined)
  const forget=turn()
  assert.equal((await forget(note('get'))).items[0].value,'猫叫豆豆')
  assert.ok((await forget(note('delete',{target}))).changed)
  assert.deepEqual((await open().turn({utterance:'查看'})(note('get'))).items,[])
  assert.equal((await turn()(note('get',alpha))).items.length,1)
  assert.throws(()=>request(note('delete',{target,workSpace:['alpha','personal']})))
  assert.equal((await turn()(note('put',{value:'编造'}))).changed,undefined)
})
test('文字用同一 LLM 读后更正，模型不能直接使用旧引用删除',async()=>{
  const memory=conversation({dir:dir()})
  const hub=taskHub({memory,core})
  const calls=[note('put',{value:'叫团子'}),note('get'),note('update',{target:'memory:personal:1',value:'叫小黑'}),note('delete',{target:'memory:personal:1'})]
  memory.voiceMind=voiceMind({models:['deepseek-flash'],key:async()=>'test',request:async()=>{
    const {tool,...args}=calls.shift()
    return Response.json({choices:[{message:{tool_calls:[{id:'a',type:'function',function:{name:tool,arguments:JSON.stringify(args)}}]}}]})
  }})
  memory.bindExecution(taskText(hub,memory,core))
  assert.match(await memory.chat('a','记住，猫叫团子'),/记住/)
  assert.match(await memory.chat('b','改成叫小黑'),/已更新/)
  await assert.rejects(memory.chat('c','忘记这条'),/invalid voice tool/)
  assert.equal(memory.notes(note('get')).items[0].value,'叫小黑')
})
test('飞书账号与会话唯一绑定，未确认不发送，消息 ID 才算回执',async()=>{
  let count=1,owner='me',sent=0
  const transport=feishuTransport({accounts:()=>[{me:'me'}],cli:async args=>{
    if(args[0]==='auth')return {identities:{user:{openId:owner,scope:'im:message im:chat:read im:message.send_as_user'}}}
    if(args[1]==='+chat-list')return {data:{chats:Array(count).fill({name:'测试',chat_id:'oc_test'})}}
    sent++
    assert.equal(args[args.indexOf('--chat-id')+1],'oc_test')
    assert.equal(JSON.parse(args[args.indexOf('--content')+1]).text,'@file')
    return {ok:true,data:{message_id:'om_test'}}
  }})
  const msg={...base,tool:'feishu',operation:'send',workSpace:['alpha'],to:'测试',body:'@file'}
  const draft=await transport.resolve(msg)
  count=2
  await assert.rejects(transport.resolve(msg))
  await assert.rejects(transport.resolve({...msg,workSpace:['studio']}))
  owner='another'
  await assert.rejects(transport.send(draft,'key'))
  assert.equal(sent,0)
  owner='me'
  assert.equal(await transport.send(draft,'key'),'om_test')
  const hub=taskHub({core,memory:{feishuDraft:assert.fail}})
  assert.match((await hub.turn({key:'k',utterance:'给其他人发消息'})(msg)).literal,/没有发送/)
})

test('所有模型工具声明操作和工作空间，后台只接受内部计划，观察无写权限',async()=>{
  const {executionTools}=await import('../src/tasks/contract.mjs')
  for(const {function:f} of executionTools){
    assert.ok(f.parameters.properties.operation.enum.length)
    assert.equal(f.parameters.properties.workSpace.type,'array')
    assert.notEqual(f.name,'life')
  }
  const seen=[]
  const memory={think:now=>seen.push(now),lifePlans:()=>[{id:'life:12',text:'读蓝晒资料',state:'active'}]}
  const jobs=taskHub({memory,background:true})
  const chat=taskHub({core,memory})
  const action={...base,tool:'life',operation:'think'}
  assert.throws(()=>chat.execute(action))
  assert.throws(()=>jobs.execute({...base,tool:'work',operation:'start'}))
  assert.throws(()=>jobs.execute({...base,tool:'feishu',operation:'send'}))
  assert.throws(()=>jobs.execute({...action,operation:'voiceSubmit'}))
  assert.deepEqual(await jobs.execute(action,{now:100}),{id:'life:think',runId:100,state:'checked'})
  assert.deepEqual(seen,[100])
  const {items}=await chat.execute({...base,tool:'observe',scope:'life'})
  assert.equal(items[0].id,'life:12')
  assert.equal(items[0].readOnly,true)
})
test('提醒改期和取消必须先读，跨端版本冲突拒绝旧写入',async()=>{
  const memory=conversation({dir:dir(),clock:()=>Date.parse('2026-12-16T10:00:00+08:00')})
  const hub=taskHub({memory,core})
  const task=(operation,fields)=>({...base,tool:'reminder',operation,...fields})
  const run=()=>hub.turn({key:'k',utterance:'明早提醒我开会',textChannel:true})
  const add=task('add',{title:'开会',at:'2026-12-17 09:00'})
  assert.match(run()(add).literal,/开会/)
  assert.match(run()(add).literal,/已有记录/)
  const first=run(),second=run()
  const target=first(task('list')).items[0].id
  second(task('list'))
  assert.match(run()(task('cancel',{target})).literal,/没有核对/)
  assert.match(first(task('snooze',{target,at:'2026-12-17 11:00'})).literal,/11:00/)
  assert.match(second(task('cancel',{target})).literal,/已变化/)
  const fresh=run()
  assert.equal(fresh(task('list')).items[0].at,'2026-12-17 11:00')
  assert.match(fresh(task('cancel',{target})).literal,/已取消/)
  assert.equal(run()(task('list')).items.length,0)
})
test('已绑定统一入口的手机与个人飞书不预判群查询、FOLO 或提醒',async()=>{
  const {phoneInput}=await import('../src/channels/app/input.mjs')
  const memory=conversation({dir:dir(),parse:assert.fail})
  const calls=[]
  memory.resolveGroup=assert.fail
  memory.voiceMind=async({utterance})=>{
    calls.push(utterance)
    return {execution:{...base,tool:'folo',count:true}}
  }
  const hub=taskHub({core,memory,feed:async(_text,_signal,_cli,feed)=>feed.count?'三条':'没有'})
  memory.bindExecution(taskText(hub,memory,core))
  assert.equal((await phoneInput('看看飞书未读，再看看 FOLO',memory)).reply,'三条')
  assert.equal(await memory.chat('a','明天提醒我看 FOLO 更新'),'三条')
  assert.equal(calls.length,2)
  assert.equal(memory.reminders().length,0)
})
test('飞书只读请求限制账号，沿用同一任务回执，不允许携带外发字段',async()=>{
  const {groupDirectory}=await import('../src/tools/feishu/groups.mjs')
  const groups=groupDirectory({cli:assert.fail,known:''})
  const calls=[]
  const memory={resolveGroup:groups.resolve,voiceSubmit(){},feishuDraft:assert.fail}
  const hub=taskHub({memory,core:{...core,jobs:{draft:async(...args)=>{calls.push(args);return {id:'work:8'}}}}})
  const execute=hub.turn({utterance:'看看未读消息',key:'one',textChannel:true})
  const read={...base,tool:'feishu',operation:'read',workSpace:['alpha']}
  assert.equal((await execute(read)).id,'work:8')
  assert.deepEqual(calls[0][2].profiles,[''])
  assert.equal(calls[0][2].inbox,true)
  assert.equal(calls[0][3],false)
  assert.throws(()=>execute({...read,body:'正文'}))
  assert.throws(()=>execute({...read,workSpace:['personal']}))
  assert.equal(calls.length,1)
})

test('后台阅读沿用当前研究计划的目标，搁置后旧引用不再执行',async()=>{
  const {lifeCap}=await import('../src/core/runtime.mjs')
  const plan={id:'life:12',state:'active',goal:'光照如何改变颜色？',next:'查公开论文'}
  const actions=[]
  const memory={lifePlans:()=>[plan],explore:(_now,r)=>actions.push(r)}
  const cap=lifeCap(memory)
  cap.onHeartbeat(100)
  await Promise.all(cap.inflight())
  assert.deepEqual(actions,[{tool:'life',operation:'explore',workSpace:['personal'],target:plan.id,goal:plan.goal,context:plan.next}])
  plan.state='retired'
  const result=await taskHub({memory,background:true}).execute(actions[0],{now:101})
  assert.equal(result.state,'stale')
  assert.equal(actions.length,1)
})
