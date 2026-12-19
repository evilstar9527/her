import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {meal,phoneAction} from '../src/mind/phone-intent.mjs'
import {phoneInput,serveInput} from '../src/channels/app/input.mjs'
import {Readable} from 'node:stream'

test('single dish, search only and an explicit open request',async()=>{
  assert.deepEqual(meal('打开美团 我要点个外卖'),{query:'',add:false})
  assert.deepEqual(meal('助手，帮我在美团点一份红烧牛肉面。'),{query:'红烧牛肉面',add:true})
  assert.deepEqual(await phoneInput('美团搜索牛肉面',{}),{food:{query:'牛肉面',add:false}})
  assert.deepEqual(meal('牛肉面',true),{query:'牛肉面',add:false})
  for(const s of ['你觉得美团怎么样','不要打开美团','如果点一份牛肉面','工作任务，点一份牛肉面','提醒我点一份米饭','帮我写代码','打开美团并付款'])assert.equal(meal(s),null)
})
test('ordinary typed chat uses the shared conversation, only outbound work needs approval',async()=>{
  let calls=0
  const m={chat:async(_,s)=>{calls++;return '收到'+s},voiceSubmit:async(_,task)=>task==='整理日报'?{id:2,started:true}:{id:3,approve:assert.fail}}
  assert.deepEqual(await phoneInput('你好',m),{reply:'收到你好'})
  assert.match((await phoneInput('工作：整理日报',m)).reply,/已经开始/)
  assert.match((await phoneInput('工作：发消息给同事',m)).reply,/待确认/)
  assert.equal(calls,1)
})
test('browser origin and oversized requests cannot submit commands',async()=>{
  const request=async(body,headers={})=>{
    const req=Readable.from([Buffer.from(body)])
    req.headers={'content-type':'application/json','x-companion-client':'android',...headers}
    let code
    await serveInput(req,{writeHead(n){code=n;return this},end(){}},{chat:assert.fail})
    return code
  }
  assert.equal(await request('{"text":"美团搜索牛肉面"}'),200)
  assert.equal(await request('{}',{origin:'https://example.org'}),403)
  assert.equal(await request(' '.repeat(6401)),413)
})
test('direct app commands only, with separate meal handling',()=>{
  assert.deepEqual(phoneAction('助手，打开微信。'),{kind:'open',app:'微信',query:''})
  assert.deepEqual(phoneAction('帮我在哔哩哔哩搜索小猫'),{kind:'search',app:'哔哩哔哩',query:'小猫'})
  assert.deepEqual(phoneAction('打开美团，我要点个外卖'),{kind:'meal',query:'',add:false})
  assert.equal(phoneAction('打开美团').kind,'open')
  assert.equal(phoneAction('请帮我打开一下微信。').app,'微信')
  assert.equal(phoneAction('把地图打开').app,'地图')
  assert.equal(phoneAction('打开微信。搜索小猫').query,'小猫')
  for(const s of ['如果打开微信','帮我在微信搜索验证码','不要打开微信','怎么打开微信','打开微信然后付款','今天天气不错'])assert.equal(phoneAction(s,true),null)
})
