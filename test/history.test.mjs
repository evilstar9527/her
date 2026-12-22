import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {EventEmitter} from 'node:events'
import {STATE_DIR} from '../src/infrastructure/config.mjs'
import {conversation} from '../src/core/conversation.mjs'
import {serveHistory} from '../src/channels/app/history.mjs'
import {relay} from '../src/channels/voice/call.mjs'
const dir=()=>fs.mkdtempSync(path.join(STATE_DIR,'history-'))
const midnight=Date.parse('2026-12-15T00:00:00+08:00')
test('history merges voice inputs by ID, separates midnight and keeps unheard answers out',async()=>{
  const d=dir()
  const m=conversation({dir:d,clock:()=>midnight+10000})
  m.recordVoice('1','听我讲讲',midnight-1500)
  m.saveVoice('1','听我讲讲','我在听',midnight-1500,midnight+100)
  m.recordVoice('2','我话还没讲完',midnight+200)
  m.recordVoice('3','工作任务，日报',midnight+300)
  m.recordVoice('4','Bearer '+'x'.repeat(60),midnight+400)
  const restart=conversation({dir:d})
  const before=await restart.history('2026-12-14'),after=await restart.history('2026-12-15')
  assert.deepEqual(before.days,['2026-12-14','2026-12-15'])
  assert.deepEqual(before.messages.map(m=>m.text),['听我讲讲'])
  assert.deepEqual(after.messages.map(m=>m.text),['我在听','我话还没讲完'])
  assert.equal(after.messages[0].at,midnight+100)
  assert.doesNotMatch(m.voiceContext(),/我话还没讲完/)
})
test('history browser requests and other installations are refused, old times remain labeled',async()=>{
  const d=dir()
  fs.writeFileSync(path.join(d,'conversation.jsonl'),JSON.stringify({id:'a',at:midnight,user:'你好',reply:'嗨'})+'\n')
  const m=conversation({dir:d})
  async function get(headers={},day='2026-12-15'){
    let code,body
    await serveHistory({url:'/history?day='+day,headers:{'x-companion-client':'android','x-companion-history':'a'.repeat(64),...headers}},
      {writeHead(c){code=c;return this},end(data){body=JSON.parse(data)}},m,d)
    return {code,body}
  }
  assert.equal((await get({origin:'https://example.org'})).code,403)
  assert.equal((await get({},'2026-02-31')).code,400)
  const result=await get()
  assert.equal(result.code,200)
  assert.ok(result.body.messages.every(m=>m.shared))
  assert.equal((await get({'x-companion-history':'b'.repeat(64)})).code,403)
})
test('yesterday is not the active prompt, explicit recall still works, current transcript comes last',async()=>{
  const m=conversation({dir:dir(),clock:()=>midnight+3600000})
  m.saveVoice('y','昨天的音乐会','上次答过了',midnight-3600000,midnight-3500000)
  m.saveVoice('n','刚才的猫','可爱')
  assert.doesNotMatch(m.voiceContext(),/昨天的音乐会/)
  assert.match(m.voiceContext(),/刚才的猫/)
  assert.doesNotMatch(m.voiceContext(true),/刚才的猫/)
  assert.match(await m.voiceRecall('音乐会',true),/昨天的音乐会/)
  assert.doesNotMatch(await m.voiceRecall('昨天我们聊过什么',true),/刚才的猫/)
  assert.match(await m.voiceRecall('昨天我们聊过什么',true),/昨天的音乐会/)
  const up=[]
  const phone=Object.assign(new EventEmitter(),{send(){},close:assert.fail})
  const cloud=Object.assign(new EventEmitter(),{send:v=>up.push(JSON.parse(v)),terminate(){}})
  relay(phone,cloud,m,assert.fail,async()=>({choice:'reply',recall:false}))
  const emit=(type,data={})=>cloud.emit('message',JSON.stringify({type,...data}))
  emit('input_audio_buffer.speech_started',{item_id:'a'})
  emit('conversation.item.input_audio_transcription.completed',{item_id:'a',transcript:'现在去音乐会吗'})
  await new Promise(r=>setImmediate(r))
  const prompt=up.at(-1).response.instructions
  assert.doesNotMatch(prompt,/昨天的音乐会/)
  assert.ok(prompt.endsWith('"现在去音乐会吗"'))
  phone.emit('close')
})

test('life edits require pairing and current version, corrections and favorites survive restart',async()=>{
  const d=dir(),m=conversation({dir:d})
  await m.chat('one','记住，我喜欢甜咖啡')
  async function post(edit,key='a') {
    const req={url:'/life',headers:{'x-companion-client':'android','x-companion-history':key.repeat(64),'content-type':'application/json'},
      method:edit?'POST':'GET',async *[Symbol.asyncIterator](){yield Buffer.from(JSON.stringify(edit))}}
    const result={}
    await serveHistory(req,{writeHead(code){result.code=code;return this},end(s){result.body=JSON.parse(s)}},m,d)
    return result
  }
  assert.equal((await post({action:'forget'})).code,403)
  const note=r=>r.body.rows.find(x=>x.id)
  const initial=note(await post())
  const pin={...initial,action:'pin'}
  assert.equal((await post(pin,'b')).code,403)
  const pinned=note(await post(pin))
  assert.ok(pinned.pinned)
  assert.equal((await post(pin)).code,409)
  assert.equal((await post({...pinned,action:'correct',text:''})).code,422)
  const corrected=note(await post({...pinned,action:'correct',text:'我喜欢黑咖啡'}))
  assert.ok(corrected.pinned)
  const next=conversation({dir:d})
  assert.match(next.voiceTurn('咖啡'),/黑咖啡/)
  assert.doesNotMatch(next.voiceContext(),/甜咖啡/)
  assert.equal(note(await post({...corrected,action:'forget'})),undefined)
  assert.doesNotMatch(m.voiceTurn('咖啡'),/黑咖啡/)
})

test('通话统计重启后可读，首包与起播回执分开，过期样本不计',async()=>{
  const {quality}=await import('../src/infrastructure/observability/quality.mjs')
  const folder=dir()
  fs.writeFileSync(path.join(folder,'quality.json'),JSON.stringify([{at:1,kind:'first',ms:5000}]))
  const q=quality(folder)
  q.record('first',120)
  q.record('audible',230)
  q.record('interrupt')
  const result=quality(folder).summary()
  assert.match(result,/首包下发 1 次，P50 120/)
  assert.match(result,/起播回执 1 次，P50 230/)
  assert.match(result,/打断 1/)
})
test('任务看板仅允许绑定手机只读访问',async()=>{
  const root=dir()
  let reads=0
  async function get(method,key){
    let code
    await serveHistory({url:'/tasks',method,headers:{'x-companion-client':'android','x-companion-history':key.repeat(64)}},
      {writeHead(c){code=c;return this},end(){}},{taskOverview(){reads++;return {tasks:[]}}},root)
    return code
  }
  assert.equal(await get('GET','a'),200)
  assert.equal(await get('GET','b'),403)
  assert.equal(await get('POST','a'),405)
  assert.equal(reads,1)
})
test('任务详情仅返回精确 ID，配对验证在查详情之前',async()=>{
  const root=dir(),ids=[]
  async function request(key){
    let code,body
    await serveHistory({url:'/tasks?id=work%3A12',method:'GET',headers:{'x-companion-client':'android','x-companion-history':key.repeat(64)}},
      {writeHead(c){code=c;return this},end(data){body=JSON.parse(data)}},
      {taskDetail(id){ids.push(id);return {task:{id},runs:[{goal:'核对日志'}]}}},root)
    return {code,body}
  }
  assert.equal((await request('a')).body.runs[0].goal,'核对日志')
  assert.equal((await request('b')).code,403)
  assert.deepEqual(ids,['work:12'])
})
test('只有已配对的手机可以提交任务对话，执行目标来自详情 URL',async()=>{
  const root=dir(),seen=[]
  async function request(method,key,origin){
    let code
    const req={url:'/tasks?id=work%3A12',method,headers:{origin,'content-type':'application/json','x-companion-client':'android','x-companion-history':key.repeat(64)},
      async *[Symbol.asyncIterator](){yield Buffer.from(JSON.stringify({text:'暂停一下',target:'work:22'}))}}
    await serveHistory(req,{writeHead(c){code=c;return this},end(){}},
      {taskDetail:id=>({task:{id}}),taskSend(id,b){seen.push([id,b.text]);return {code:200,data:{}}}},root)
    return code
  }
  assert.equal(await request('POST','b'),403)
  assert.equal(await request('GET','a'),200)
  assert.equal(await request('POST','b'),403)
  assert.equal(await request('POST','a','https://example.org'),403)
  assert.equal(await request('POST','a'),200)
  assert.deepEqual(seen,[['work:12','暂停一下']])
})
test('语音草稿仅接收配对设备音频，不自动派发任务',async()=>{
  const root=dir()
  let calls=0
  async function post(key,bytes){
    let code
    const req={url:'/tasks/speech',method:'POST',headers:{'x-companion-client':'android','x-companion-history':key.repeat(64),'content-type':'audio/wav'},
      async *[Symbol.asyncIterator](){yield Buffer.alloc(bytes)}}
    await serveHistory(req,{writeHead(c){code=c;return this},end(){}},{transcribe:async()=>{calls++;return '先看看'}},root)
    return code
  }
  assert.equal(await post('a',99),403)
  await serveHistory({url:'/tasks',method:'GET',headers:{'x-companion-client':'android','x-companion-history':'a'.repeat(64)}},
    {writeHead(){return this},end(){}},{taskOverview:()=>({tasks:{counts:{}}})},root)
  assert.equal(await post('b',99),403)
  assert.equal(await post('a',2000001),413)
  assert.equal(await post('a',99),200)
  assert.equal(calls,1)
})
test('paired board search can include chat and filters secrets',async()=>{
  const memory=conversation({dir:dir()})
  memory.saveVoice('v','小猫的名字叫阿栗','记住了',Date.now()-50,Date.now())
  const rows=await memory.localRecall('阿栗',true)
  assert.ok(rows.some(x=>x.group==='对话'&&x.text.includes('阿栗')))
  assert.deepEqual(await memory.localRecall('Bearer '+'a'.repeat(60),true),[])
})

test('new session only accepts a registered route from the paired Android device; lookup never executes',async()=>{
  const root=dir(),headers={'x-companion-client':'android','x-companion-history':'f'.repeat(64),'x-her-protocol':'2','content-type':'application/json'}
  const target={device:'mac',area:'personal',engine:'codex'}
  const input={...target,text:' first ',key:'abcdabcdabcdabcd'}
  const calls=[]
  const memory={nodes:{status:()=>[{role:'mac',routes:[target],online:true}]},
    history:()=>({}),startSession:r=>{calls.push(r);return r.lookup?{code:404}:{id:'work:12'}}}
  async function request(fields={},h={},pair=false){
    const req={headers:{...headers,...h},method:pair?'GET':'POST',url:pair?'/history?day=2026-12-20':'/tasks/new',
      async *[Symbol.asyncIterator](){yield Buffer.from(JSON.stringify({...input,...fields}))}}
    let status,data
    await serveHistory(req,{setHeader(){},writeHead(code){status=code;return this},end(b){data=JSON.parse(b)}},memory,root)
    return {status,data}
  }
  assert.equal((await request()).status,403)
  await request({}, {},true)
  assert.equal((await request({}, {'x-companion-history':'1'.repeat(64)})).status,403)
  for(const field of [{area:'/tmp'},{device:'ubuntu'},{engine:'claude'},{text:''},{key:'short'}])
    assert.ok([409,422].includes((await request(field)).status))
  assert.equal(calls.length,0)
  assert.deepEqual(await request({cwd:'/tmp',resume:'other'}),{status:200,data:{id:'work:12'}})
  assert.deepEqual(calls[0],{target,text:'first',key:input.key,offline:false,lookup:false})
  assert.equal((await request({}, {'x-her-lookup':'1'})).status,404)
  assert.equal(calls[1].lookup,true)
})
