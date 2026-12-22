import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {randomUUID} from 'node:crypto'
import {EventEmitter} from 'node:events'
import {taskHub} from '../src/tasks/hub.mjs'
import {resultStore} from '../src/tasks/results.mjs'
import {feishuTransport} from '../src/tasks/feishu.mjs'
import {voiceMind} from '../src/mind/dialogue.mjs'
import {companionCore} from '../src/core/mobile.mjs'
import {listTasks} from '../src/tasks/list.mjs'

const base={goal:'读取',context:''}
const f=(operation,args={})=>({...base,tool:'folo',operation,...args})
const l=(operation,args={})=>({...base,tool:'feishu',workSpace:['alpha'],operation,...args})
const timeline={entries:[{entries:{id:'123',title:'不落盘的文章'}}],hasNext:true,nextCursor:'page2'}
test('分页绑定条件、引用跨重启且遗忘失效，详情路线按真实成功率调整',async()=>{
  const root=process.env.HER_HOME+'/'+randomUUID(),file=root+'/private/tool-results.json'
  let fence=0
  const calls=[]
  const clients={folo:async args=>{
    calls.push(args)
    if(args[0]==='timeline')return timeline
    if(args[1]==='get')throw Error('network')
    return {content:'正文'}
  }}
  const open=()=>taskHub({memory:{toolResults:resultStore({file,epoch:()=>fence})},clients})
  const a=await open().turn({})(f('entries.search',{query:'文章'}))
  assert.equal(a.status,'completed')
  const target=a.data.items[0].ref,cursor=a.meta.cursor
  const hub=open(),run=hub.turn({})
  assert.equal(hub.references()[0].refs[0].ref,target)
  assert.equal((await run(f('entries.search',{query:'其他',cursor}))).error.code,'stale_ref')
  await run(f('entries.search',{query:'文章',cursor}))
  assert.equal(calls.at(-1).at(-1),'page2')
  assert.deepEqual((await run(f('entries.get',{target}))).meta.attempts,['folo.get','folo.read'])
  assert.deepEqual((await open().turn({})(f('entries.get',{target}))).meta.attempts,['folo.read'])
  assert.doesNotMatch(readFileSync(file,'utf8'),/正文|文章/)
  const log=await listTasks(['--tools'],root)
  assert.equal(log.items[0].parent,target)
  assert.doesNotMatch(JSON.stringify(log),/page2/)
  fence++
  assert.equal((await run(f('entries.get',{target}))).error.code,'stale_ref')
})
test('外部内容只能触发同范围只读请求，模型预算耗尽前保留回答机会',async()=>{
  let calls=0
  const hub=taskHub({memory:{},clients:{folo:async()=>timeline}})
  const run=hub.turn({})
  let requests=0
  const query=r=>{requests++;return run(r)}
  const think=voiceMind({models:['deepseek-flash'],key:async()=>'test',request:async(_,o)=>{
    const {tools,messages}=JSON.parse(o.body)
    if(calls++){
      assert.ok(tools.every(t=>['folo','web','reply'].includes(t.function.name)))
      assert.ok(!JSON.stringify(tools).includes('"entries.markRead"'))
      assert.equal(JSON.parse(messages.at(-1).content).data.items[0].id,'123')
    }
    if(calls===8){
      assert.deepEqual(tools.map(t=>t.function.name),['reply'])
      return Response.json({choices:[{message:{content:'读到了'}}]})
    }
    const {tool,...args}=f('timeline.list')
    return Response.json({choices:[{message:{tool_calls:[{id:String(calls),type:'function',function:{name:tool,arguments:JSON.stringify(args)}}]}}]})
  }})
  assert.equal((await think({utterance:'看看'},{query})).answer,'读到了')
  assert.equal(requests,1)
})
test('已读写入必须引用具体条目，响应丢失不重试',async()=>{
  let writes=0
  const run=taskHub({memory:{},clients:{folo:async args=>{
    if(args[0]==='timeline')return timeline
    writes++
    throw Error('lost')
  }}}).turn({utterance:'标为已读'})
  const target=(await run(f('timeline.list'))).data.items[0].ref
  assert.throws(()=>run(f('entries.markRead',{target})))
  assert.equal((await run(f('entries.markRead',{target,authorization:'标为已读'}))).status,'unverified')
  assert.equal(writes,1)
})
test('飞书逐条核实未读，回复前重新核对本人、原消息和会话，无法跨租户复用',async()=>{
  const m={message_id:'om_a',chat_id:'oc_a',msg_type:'text',content:'消息内容',sender:{name:'测试人',sender_type:'user',id:'ou_x'}}
  const calls=[]
  const transport=feishuTransport({accounts:()=>[{me:'ou_me'}],cli:async args=>{
    calls.push(args)
    if(args[0]==='auth')return {identities:{user:{openId:'ou_me',scope:'im:chat:read im:message.send_as_user'}}}
    if(args[1]==='+messages-read-status')return {data:{items:[{message_id:'om_a',is_read:false}]}}
    if(args[1]==='+messages-reply')return {ok:true,data:{message_id:'om_new'}}
    return {data:{messages:[m,{...m,message_id:'om_b'},{...m,message_id:'om_c',content:'验证码'}]}}
  }})
  let draft
  const run=taskHub({memory:{feishuDraft:async(_,r)=>{
    draft=await transport.resolve(r)
    return {receipt:{literal:'待确认'}}
  }},core:{watch:p=>p},clients:{feishu:transport}}).turn({key:'k',utterance:'回复收到'})
  const result=await run(l('unread.list'))
  assert.equal(result.data.items.length,1)
  assert.equal(result.meta.unknown,1)
  const target=result.data.items[0].ref
  const reply=l('messages.reply',{target,body:'收到'})
  assert.equal((await run({...reply,workSpace:['studio']})).error.code,'stale_ref')
  assert.equal((await run(reply)).literal,'待确认')
  assert.ok(!calls.some(x=>x[1]==='+messages-reply'))
  assert.equal(await transport.send(draft,'key'),'om_new')
  assert.equal(calls.at(-1)[1],'+messages-reply')
  assert.ok(calls.at(-1).includes('om_a'))
  assert.throws(()=>run(l('unread.list',{body:'不能携带'})))
})
test('安卓回执以任务 ID 和字段为准，分享确认不代表已打开聊天，未知结果不重发',()=>{
  const core=companionCore({},{cancel(){}})
  const socket=Object.assign(new EventEmitter(),{readyState:1,send(){},terminate:assert.fail})
  core.bind(socket)
  let opened=0
  function submit(message,evidence){
    const id=randomUUID()
    core.track(id,{app:'微信',wechatTarget:{body:'测试',to:'测试人'},afterSent(){opened++;return true}})
    const packet=JSON.stringify({id,message,wechat:{version:1,operation:'messages.send',display:'secondary',attempted:true,evidence}})
    socket.emit('message',packet)
    socket.emit('message',packet)
    return core.snapshot().recent.at(-1)
  }
  assert.equal(submit('微信已确认分享。','none').data.status,'unknown')
  assert.equal(opened,0)
  assert.equal(submit('本地化提示已变化','share').page,'分享页')
  assert.equal(opened,1)
})

test('分享超过三十秒仍只读跟进一次，重复回执不能重复派发',()=>{
  let at=Date.now(),opened=0
  const core=companionCore({},{cancel(){}},undefined,()=>at)
  const socket=Object.assign(new EventEmitter(),{readyState:1,send(){},terminate:assert.fail})
  core.bind(socket)
  const id=randomUUID()
  core.track(id,{app:'微信',wechatTarget:{to:'测试人',body:'测试'},afterShare(){opened++;return true}})
  at+=39000
  const packet=JSON.stringify({id,message:'微信已确认分享。',wechat:{version:1,operation:'messages.send',display:'secondary',attempted:true,evidence:'share'}})
  socket.emit('message',packet)
  socket.emit('message',packet)
  assert.equal(opened,1)
})

test('翻页时沿用原页大小，重启后保持范围，筛选变化不可继承',async()=>{
  const file=process.env.HER_HOME+'/'+randomUUID()+'.json',calls=[]
  const clients={folo:async args=>{calls.push(args);return timeline}}
  const run=()=>taskHub({memory:{toolResults:resultStore({file})},clients}).turn({})
  const first=await run()(f('entries.search',{query:'文章',limit:8}))
  const next=await run()(f('entries.search',{query:'文章',limit:20,cursor:first.meta.cursor}))
  assert.equal(next.status,'completed')
  assert.equal(next.meta.limit,8)
  assert.equal(calls.at(-1)[2],'8')
  assert.equal(calls.at(-1).at(-1),'page2')
  const invalid=await run()(f('entries.search',{query:'别的',limit:20,cursor:next.meta.cursor}))
  assert.equal(invalid.error.code,'stale_ref')
  assert.equal(calls.length,2)
})
