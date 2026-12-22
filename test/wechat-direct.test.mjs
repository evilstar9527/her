import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {wechatDraft,directWechatEnabled} from '../src/tools/mobile/messages.mjs'
import {relay} from '../src/channels/voice/call.mjs'
import {screens} from '../src/tools/mobile/screen.mjs'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const direct=()=>wechatDraft(Date.now,()=>true)
const enabled='- Companion 在实时语音中按我的明确指令发微信，收件人和正文明确后直接发送，不复述、不二次确认。缺少信息只问缺的部分。 <!-- pref:abcdef 2026-12-16 test -->'
test('撤销直接发送偏好立即生效',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'wechat-mode-'))
  fs.mkdirSync(path.join(root,'preferences'))
  const file=path.join(root,'preferences/general.md')
  const d=wechatDraft(Date.now,()=>directWechatEnabled(root))
  fs.writeFileSync(file,enabled)
  assert.equal(d.consume('给小明发微信说我到了').send.body,'我到了')
  fs.writeFileSync(file,'')
  assert.ok(!d.consume('给小明发微信说我到了').send)
})
test('收件人和正文都有就直接派发，重复识别、取消、含糊指代、引用不发送',()=>{
  for(const s of ['直接给小明发个微信说我到了。','微信给小明发消息说我到了。','帮我发微信给小明，今晚吃什么？','微信发给小明，今晚吃什么？']){
    const d=direct()
    const result=d.consume(s)
    assert.deepEqual(result.send,{to:'小明',body:s.includes('今晚')?'今晚吃什么？':'我到了。'})
    assert.ok(!result.literal)
    result.dispatched()
    assert.ok(!d.consume(s)?.send)
    assert.ok(!d.consume('直接发')?.send)
  }
  for(const s of ['别给小明发微信说我到了','他说给小明发微信说我到了','如果微信给小明发消息说我到了','给小明发微信说验证码123456','给他发个微信说我到了','给小明发个微信吧','给小明发微信，先别发','微信有什么消息','给小明发微信了吗？','微信给小明发消息了没？','直接发','给小明和小红发微信说你好']){
    assert.ok(!direct().consume(s)?.send,s)
  }
})
test('分轮只问缺的部分，取消、过期、换任务、挂断清除收件人',()=>{
  let now=0
  const d=wechatDraft(()=>now,()=>true)
  const ask=()=>d.consume('帮我给小明发个微信。')
  assert.equal(ask().literal,'要发什么？')
  ask().played()
  assert.deepEqual(d.consume('就说我到了。').send,{to:'小明',body:'我到了。'})
  const missing=d.consume('帮我发个微信说我到了。')
  assert.equal(missing.literal,'发给谁？')
  missing.played()
  assert.deepEqual(d.consume('给小明。').send,{to:'小明',body:'我到了。'})
  for(const action of [()=>d.clear(),()=>{now+=31000},()=>d.consume('算了'),()=>d.consume('帮我点一下外卖。')]){
    ask().played()
    assert.ok(!action()?.send)
    assert.ok(!d.consume('就说我到了')?.send)
  }
})
test('实时语音最终转写直接进入微信通道，无复述或工作任务',async()=>{
  const out=[],spoken=[]
  const phone=Object.assign(new EventEmitter(),{send:x=>out.push(x),close:assert.fail})
  const cloud=Object.assign(new EventEmitter(),{send(){},terminate(){}})
  const screen=screens(assert.fail)
  const dir=path.join(process.env.HER_BRAIN,'preferences')
  fs.mkdirSync(dir,{recursive:true})
  const file=path.join(dir,'general.md')
  const old=fs.existsSync(file)?fs.readFileSync(file,'utf8'):''
  fs.writeFileSync(file,old+'\n'+enabled+'\n')
  try{
    relay(phone,cloud,{recordVoice:assert.fail,saveVoice:assert.fail,voiceSubmit:assert.fail},
      async t=>{spoken.push(t);return Buffer.alloc(4)},async()=>'send',screen)
    const emit=(type,data)=>cloud.emit('message',JSON.stringify({type,...data}))
    emit('session.updated',{provider:'doubao'})
    for(const msg of ['screen:v6','inbox:v1'])phone.emit('message',msg,false)
    emit('input_audio_buffer.speech_started',{item_id:'a'})
    emit('conversation.item.input_audio_transcription.completed',{item_id:'a',transcript:'直接给文件传输助手发个微信说我到了。'})
    await new Promise(r=>setImmediate(r))
    const commands=out.filter(x=>typeof x==='string'&&x.startsWith('screen:{')).map(x=>JSON.parse(x.slice(7)))
    assert.deepEqual(commands.map(x=>x.wechat),[{to:'文件传输助手',body:'我到了。'}])
    assert.deepEqual(spoken,[])
  }finally{phone.emit('close');screen.cancel();fs.writeFileSync(file,old)}
})

import {privateMessageRequest,contactLookup} from '../src/tools/mobile/messages.mjs'
test('转写漏掉微字只询问渠道，收到明确渠道才使用原收件人和正文',()=>{
  const d=direct()
  const text='给小明发个信，说晚上好。'
  assert.equal(privateMessageRequest(text),true)
  const prompt=d.consume(text)
  assert.equal(prompt.stage,'messageChannel')
  assert.ok(!prompt.send)
  prompt.played()
  assert.deepEqual(d.consume('微信。').send,{to:'小明',body:'晚上好。'})
  assert.ok(!d.consume('微信。')?.send)
  d.consume(text).played()
  assert.ok(!d.consume('我服了，发微信，你为啥要飞书呢？')?.send)
  assert.ok(!d.consume('微信')?.send)
  assert.equal(privateMessageRequest('工作任务，给同事发消息'),false)
  assert.equal(privateMessageRequest('用飞书给同事发消息'),false)
  assert.deepEqual(contactLookup('你搜索一下小明。',{app:'微信'}),{to:'小明',lookup:true})
  assert.equal(contactLookup('你搜索一下小明。',{app:'美团'}),undefined)
  assert.equal(contactLookup('搜索一下聊天记录。',{app:'微信'}),undefined)
})
test('即使模型主张工作派单，私人消息也不能进入飞书。渠道补齐后才交给手机',async()=>{
  const out=[],spoken=[],work=[],metrics=[]
  const phone=Object.assign(new EventEmitter(),{send:x=>out.push(x),close:assert.fail})
  const cloud=Object.assign(new EventEmitter(),{send(){},terminate(){}})
  const screen=screens(assert.fail)
  const file=path.join(process.env.HER_BRAIN,'preferences/general.md')
  fs.mkdirSync(path.dirname(file),{recursive:true})
  const old=fs.existsSync(file)?fs.readFileSync(file,'utf8'):''
  fs.writeFileSync(file,old+'\n'+enabled+'\n')
  try{
    relay(phone,cloud,{voiceSubmit:async()=>work.push('work'),metric:k=>metrics.push(k)},
      async t=>{spoken.push(t);return Buffer.alloc(4)},async()=>'delegate',screen)
    const emit=(type,data)=>cloud.emit('message',JSON.stringify({type,...data}))
    emit('session.updated',{provider:'doubao'})
    for(const msg of ['screen:v6','inbox:v1'])phone.emit('message',msg,false)
    async function say(item_id,transcript){
      emit('input_audio_buffer.speech_started',{item_id})
      emit('conversation.item.input_audio_transcription.completed',{item_id,transcript})
      await new Promise(r=>setImmediate(r))
      const end=out.at(-1)
      if(typeof end==='string' && end.startsWith('end:'))phone.emit('message',end.replace('end:','played:'),false)
    }
    await say('a','给小明发个信，说晚上好。')
    assert.deepEqual(spoken,['用哪个应用发？'])
    await say('b','微信。')
    const commands=out.filter(x=>typeof x==='string'&&x.startsWith('screen:{')).map(x=>JSON.parse(x.slice(7)))
    assert.deepEqual(commands.map(x=>x.wechat),[{to:'小明',body:'晚上好。'}])
    phone.emit('message','screen-result:'+commands[0].id+':没能打开微信联系人搜索，没有发送。',false)
    await say('c','你搜索一下小明。')
    const search=out.filter(x=>typeof x==='string'&&x.startsWith('screen:{')).map(x=>JSON.parse(x.slice(7))).at(-1)
    assert.deepEqual(search.wechat,{to:'小明',lookup:true})
    assert.deepEqual(work,[])
  }finally{phone.emit('close');screen.cancel();fs.writeFileSync(file,old)}
})

import {transferPoint,transferCheck} from '../src/tools/mobile/parallel-check.mjs'
test('查找自检固定目标、无正文；私人选择器只匹配本轮精确目标，不使用测试账号兜底',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wechat-lookup-'))
  fs.writeFileSync(path.join(dir,'transfer-check.json'),JSON.stringify({at:Date.now(),lookup:true,to:'小明',body:'不得发送'}))
  let command
  transferCheck(dir,{online:true,inflight:()=>false,track(){},send:text=>{command=JSON.parse(text.slice(7))}})
  assert.deepEqual(command.wechat,{to:'文件传输助手',lookup:true})
  const rows=['选择一个聊天','文件传输助手'].map((label,i)=>({label,x:100,y:100+200*i,confidence:1}))
  assert.notEqual(transferPoint(rows,0,'recipient').op,'pick')
  rows[1].label='recipient'
  assert.equal(transferPoint(rows,0,'recipient').op,'pick')
  assert.notEqual(transferPoint([...rows,rows[1]],0,'recipient').op,'pick')
  const preview=['发送给','recipient','body','取消','发送'].map((label,i)=>({label,x:i*150,y:Math.min(i,3)*120,confidence:1}))
  assert.equal(transferPoint(preview,3,'recipient').op,'send')
  for(const row of preview.filter(x=>x.label!=='取消'))assert.notEqual(transferPoint(preview.filter(r=>r!==row),3,'recipient').op,'send')
})

test('切屏后的微信窗口只看当下证据，历史不会包含正文或坐标',async()=>{
  const {transferFrame,decideTransfer}=await import('../src/tools/mobile/transfer.mjs')
  const rows=labels=>labels.map((label,i)=>({label,confidence:1,x:300,y:100+i*100}))
  const frame=transferFrame(rows(['选择一个聊天','recipient','隐私']),'recipient')
  assert.deepEqual(frame,['recipient','选择一个聊天'])
  let observed
  const ask=async(_,data)=>{observed=data;return {op:'chat'}}
  assert.equal((await decideTransfer(rows(['recipient','body']),6,'recipient',false,ask,[{frame}])).op,'chat')
  assert.deepEqual(observed.change,{appeared:['body'],gone:['选择一个聊天']})
  assert.equal((await decideTransfer(rows(['recipient']),6,'recipient',false,ask,[{frame:['recipient','body']}])).op,'wait')
})

test('最近转发和会话列表重复时只取唯一列表项，预览和同名联系人仍严格核实',()=>{
  const row=(label,y,extra={})=>({label,y,x:300,confidence:1,...extra})
  const strip=row('recipient',200,{shortcut:true})
  const list=row('recipient',600)
  const picker=[row('选择一个聊天',40),strip,list]
  const select=rows=>transferPoint(rows,0,'recipient')
  assert.deepEqual(select(picker),{op:'pick',x:300,y:600})
  assert.deepEqual(select([picker[0],list,strip]),select(picker))
  for(const rows of [picker.slice(0,2),[...picker,row('recipient',700)],[...picker.slice(0,2),row('recipient',100)]]){
    assert.equal(select(rows).op,'wait')
  }
  assert.equal(transferPoint([...picker,row('发送给',30),row('body',400),row('发送',500)],3,'recipient').op,'wait')
})
test('标题重读证据仅可核对气泡，不能选人、发送或把列表摘要当作聊天',()=>{
  const rows=['title','body'].map(label=>({label,confidence:1}))
  const add=label=>[...rows,{label,confidence:1}]
  assert.equal(transferPoint(rows,6,'recipient').op,'chat')
  assert.equal(transferPoint(add('通讯录'),5,'recipient').op,'wait')
  assert.equal(transferPoint(add('发送给'),5,'recipient').op,'wait')
  assert.notEqual(transferPoint(add('选择一个聊天'),0,'recipient').op,'pick')
  assert.equal(transferPoint([...add('发送给'),{label:'发送',confidence:1}],3,'recipient').op,'wait')
})

test('居中换行的完整名称只能打开选择器预览，不能确认发送或核实聊天页',()=>{
  const picker={label:'选择一个聊天',confidence:1}
  const wrapped={label:'wrapped',confidence:.9,x:165,y:480}
  const select=rows=>transferPoint(rows,0,'recipient')
  assert.equal(select([picker,wrapped]).op,'pick')
  assert.equal(select([picker,wrapped,wrapped]).op,'wait')
  assert.equal(select([wrapped]).op,'wait')
  const preview=['发送给','发送','body'].map(label=>({label,confidence:1}))
  assert.equal(transferPoint([wrapped,...preview],3,'recipient').op,'wait')
  assert.equal(transferPoint([wrapped,preview[2]],5,'recipient').op,'wait')
})

test('only the last unattempted smoke message can be explicitly resumed once',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'transfer-resume-'))
  const file=path.join(dir,'transfer-check.json'),at=Date.now(),sent=[]
  const run=()=>{
    fs.writeFileSync(file,JSON.stringify({at,resumeRun:'test',to:'other',body:'wrong'}))
    transferCheck(dir,{online:true,inflight:()=>false},at,{wechat:x=>sent.push(x)})
  }
  for(const attempted of [true,undefined,false]){
    fs.writeFileSync(file+'.used',JSON.stringify({at,chat:true}))
    fs.writeFileSync(path.join(dir,'continuity.json'),JSON.stringify({pending:[],history:[{app:'微信',at,endedAt:at,runId:'test',
      data:{operation:'messages.send',attempted,status:'not_attempted'}}]}))
    run();run()
    assert.equal(sent.length,attempted===false?1:0)
  }
  assert.equal(sent[0].send.to,'文件传输助手')
  assert.match(sent[0].send.body,/^Companion 对话测试 /)
})
