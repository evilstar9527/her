import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {EventEmitter} from 'node:events'
import {groupDirectory,wantsGroup} from '../src/tools/feishu/groups.mjs'
import {workBridge} from '../src/tools/work/bridge.mjs'
import {ChatDaemon} from '../src/core/daemon.mjs'
import {stdoutIO} from '../src/channels/feishu/io.mjs'
import {STATE_DIR,config} from '../src/infrastructure/config.mjs'
import {relay} from '../src/channels/voice/call.mjs'
import {phoneInput} from '../src/channels/app/input.mjs'

const original='帮我看看工作室工作室里的绘画，整理一下陈小明今天的建议。'
const now=()=>Date.parse('2026-12-15T21:18:42+08:00')
const item=(content,chat_id='oc_main')=>({chat_id,content,create_time:'2026-12-15 17:00',msg_type:'text',sender:{name:'陈小明',sender_type:'user'}})
function setup(fail=false) {
  const dir=fs.mkdtempSync(path.join(STATE_DIR,'groups-'))
  const reads=[],privateOut=[],work=[],summaries=[],remote=[]
  const cli=async args=>{
    if(args.includes('+chat-list')) {
      if(!args.includes('studio'))throw Error('missing_scope')
      return {data:{chats:[{chat_id:'oc_main',name:'studio'},{chat_id:'oc_other',name:'Studio beta feedback'}]}}
    }
    reads.push(args)
    if(fail) throw Error('permission')
    return {data:{messages:[item('建议优化体验'),item('验证码 123456'),item('其他群','oc_other'),item('反馈群建议','oc_feedback')]}}
  }
  const groups=groupDirectory({clock:now,known:'反馈群 `oc_feedback`',cli,local:async q=>{summaries.push(q);return '结论：陈小明建议优化体验。\n工作专属结果'}})
  let bridge
  const d=new ChatDaemon({now,io:stdoutIO(x=>work.push(x)),stateFile:path.join(dir,'state.json'),cfg:{...config.chat,cwd:dir},
    contextFn:()=>'',mcpConfig:false,catchUp:false,personal:{name:'personal',bindWork(daemon){
      return bridge=workBridge(daemon,(_,s)=>privateOut.push(s),true,groups)
    }},runFn:opts=>{remote.push(opts);return {promise:Promise.resolve({result:{text:'远程结果'}})}}})
  return {groups,d,bridge,reads,work,privateOut,summaries,remote}
}
test('口误澄清、选定即查并在通话里听到结论、真实队列、工作卡片和个人进度分离',async()=>{
  const {d,bridge,reads,work,privateOut,summaries}=setup()
  const spoken=[],down=[]
  const phone=Object.assign(new EventEmitter(),{send:x=>down.push(x),close:assert.fail})
  const cloud=Object.assign(new EventEmitter(),{send(){},terminate(){}})
  const emit=(type,data={})=>cloud.emit('message',JSON.stringify({type,...data}))
  relay(phone,cloud,{...bridge,taskResolve:bridge.resolve,taskControl:bridge.control,taskSnapshot:bridge.snapshot,voiceContext:()=>'',recordVoice:assert.fail},
    async s=>{spoken.push(s);return Buffer.from([1,2])},ctx=>({choice:ctx['用户 最新发言']==='第一个。'?'hold':'group'}))
  emit('session.updated',{provider:'doubao'})
  phone.emit('message','route:headset',false)
  async function say(item_id,transcript) {
    emit('input_audio_buffer.speech_started',{item_id})
    emit('conversation.item.input_audio_transcription.completed',{item_id,transcript})
    await new Promise(resolve=>setImmediate(resolve))
    assert.equal(down.at(-1),'end:'+item_id)
    phone.emit('message','played:'+item_id,false)
  }
  await say(1,original)
  assert.match(spoken[0],/beta feedback/)
  assert.equal(work.length,0)
  await say(2,'第一个。')
  assert.match(spoken[1],/看一下/)
  assert.doesNotMatch(spoken.join(''),/确认执行/)
  await d.idle()
  assert.equal(reads.length,1)
  assert.ok(reads[0].includes('oc_main') && reads[0].includes('studio'))
  assert.match(summaries[0],/建议优化体验/)
  assert.doesNotMatch(summaries[0],/验证码|其他群|反馈群建议/)
  assert.match(work.join(''),/工作专属结果/)
  await new Promise(resolve=>setTimeout(resolve,650))
  assert.match(spoken.at(-1),/陈小明建议优化体验/)
  assert.doesNotMatch(privateOut.join(''),/陈小明|优化体验/)
  assert.doesNotMatch(privateOut.join('')+spoken.at(-1),/工作专属结果/)
  phone.emit('close')
})
test('缺主账号目录权限时仍可读已知反馈群，分析交给 Ubuntu 无工具 Claude',async()=>{
  const {bridge,d,remote,reads}=setup()
  await bridge.handle({id:'q',text:'看一下公司反馈群昨天的消息'})
  await d.idle()
  assert.ok(reads[0].includes('2026-12-14T00:00:00+08:00'))
  assert.equal(remote[0].readOnlySummary,true)
  assert.ok(remote[0].machine)
  assert.match(remote[0].prompt,/反馈群建议/)
})
test('权限错误不编造结果，手机澄清不串到其他对话',async()=>{
  const {bridge,d,groups,reads,work}=setup(true)
  assert.match((await phoneInput('帮我看看项目群消息',bridge)).reply,/哪个/)
  assert.equal(await groups.resolve('studio','private'),undefined)
  assert.match((await phoneInput('Studio 群',bridge)).reply,/正在查/)
  await d.idle()
  assert.equal(reads.length,1)
  assert.match(bridge.voiceProgress(),/读取失败/)
  assert.match(work.join(''),/读取失败/)
})
test('不把否定、举例、其他平台和能力询问变成飞书查询',()=>{
  for(const text of ['不要看群消息','如果帮我看群消息','帮我看微信群消息','你有没有权限读取群消息？'])assert.equal(wantsGroup(text,'group'),false)
})
test('只说群名可以接上追问，取消后不再复用原问题',async()=>{
  const groups=groupDirectory({clock:now,known:'反馈群 oc_feedback',cli:async args=>({data:{chats:args.includes('studio')?[]:[{chat_id:'oc_feedback',name:'客户体验'},{chat_id:'oc_rd',name:'产品开发'}]}})})
  await groups.resolve('看看昨天那个项目群消息','voice')
  const plan=await groups.resolve('产品开发','voice')
  assert.equal(plan.group.id,'oc_rd')
  assert.match(plan.group.start,/2026-12-14/)
  assert.equal((await groups.resolve('帮我看一下「反馈群」的消息','voice')).group.id,'oc_feedback')
  await groups.resolve('看看项目群消息','voice')
  await groups.resolve('算了','voice')
  assert.equal(await groups.resolve('产品开发','voice'),undefined)
  assert.equal(wantsGroup('你能看群消息吗？','group'),false)
})

test('泛问飞书默认跨账号查未读，不用查群目录，不混入已读、本人、未知或敏感消息',async()=>{
  const calls=[],queries=[]
  const analyze=org=>async prompt=>{
    queries.push(org)
    const {messages}=JSON.parse(prompt)
    assert.equal(messages.length,1)
    assert.equal(messages[0].at(-1),org+'未读')
    return '结论：请核对排期。\n完整内容'
  }
  const groups=groupDirectory({clock:now,local:analyze('Studio'),cli:async args=>{
    const org=args.includes('studio')?'Studio':'工作'
    if(args.includes('+messages-search')) {
      const messages=Array.from({length:52},(_,i)=>({...item(i===0?org+'未读':i===1?'验证码 123456':'已读'),message_id:'om_'+i}))
      return {data:{messages}}
    }
    assert.ok(args.includes('+messages-read-status'))
    const ids=args.at(-1).split(',')
    calls.push(ids.length)
    return {data:{items:ids.filter(id=>id!=='om_2').map(message_id=>({message_id,is_read:!['om_0','om_1'].includes(message_id)}))}}
  }})
  for(const s of ['看看飞书消息','帮我看看未读消息','查一下飞书有没有新消息','看看飞书里的群消息','看看飞书','看看群消息','看看飞书未读']) {
    const plan=await groups.resolve(s,'live')
    assert.equal(plan.group.inbox,true,s)
    assert.deepEqual(plan.group.profiles,['','studio'])
    assert.equal(plan.group.chatType,s.includes('群消息')?'group':null)
  }
  const plan=await groups.resolve('看看飞书消息','live')
  const cur={job:{...plan,text:plan.task},startedAt:now()}
  const result=await groups.report(cur,analyze('工作'))
  assert.match(cur.groupBrief,/部分结果.*核对排期/)
  assert.match(result.result.text,/完整内容/)
  assert.deepEqual(calls.sort(),[2,2,50,50])
  assert.equal(queries.length,2)
  assert.deepEqual((await groups.resolve('查工作飞书未读消息','live')).group.profiles,[''])
  assert.equal(await groups.resolve('别查飞书未读消息','live'),undefined)
})
test('未读核对失败不能说没有新消息，已读不做模型分析',async()=>{
  const groups=groupDirectory({clock:now,local:assert.fail,cli:async args=>{
    if(args.includes('+messages-search'))return {data:{messages:[{...item('已读'),message_id:'om_x'}]}}
    if (!args.includes('studio')) throw Error('unavailable')
    return {data:{items:[{message_id:'om_x',is_read:true}]}}
  }})
  const plan=await groups.resolve('看看飞书消息','voice')
  const cur={job:{...plan,text:plan.task},startedAt:now()}
  await groups.report(cur,assert.fail)
  assert.match(cur.groupBrief,/工作飞书没查完/)
  assert.match(cur.groupBrief,/studio没有未读/i)
})

test('未读滚动同步复用摘要，去重并移除已读，失败后从上次成功时间重试',async()=>{
  let time=now(),batch=0
  const starts=[],seen=[]
  const groups=groupDirectory({clock:()=>time,cli:async args=>{
    if(args.includes('+messages-search')){
      starts.push(Date.parse(args[args.indexOf('--start')+1]))
      if(batch===1)throw Error('offline')
      return {data:{messages:(batch?['b','b']:['a']).map(id=>({...item(id),message_id:'om_'+id}))}}
    }
    return {data:{items:args.at(-1).split(',').map(message_id=>({message_id,is_read:batch>0 && message_id==='om_a'}))}}
  }})
  async function check(){
    const plan=await groups.resolve('查工作飞书未读消息','live')
    return groups.report({job:{...plan,text:plan.task},startedAt:time},async p=>{
      seen.push(JSON.parse(p).messages.map(m=>m.at(-1)))
      return '结论：完成。'
    })
  }
  await check()
  await check()
  assert.equal(starts.length,1)
  time+=180000
  batch++
  await assert.rejects(check(),/unread unavailable/)
  batch++
  time+=180000
  await check()
  time+=180000
  await check()
  assert.deepEqual(seen,[['a'],['b']])
  assert.deepEqual(starts.slice(1),[now()-120000,now()-120000,now()+240000])
})
