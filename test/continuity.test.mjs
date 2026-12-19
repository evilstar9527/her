import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import { EventEmitter } from 'node:events'
import { STATE_DIR,config } from '../src/infrastructure/config.mjs'
import { ChatDaemon } from '../src/core/daemon.mjs'
import { stdoutIO } from '../src/channels/feishu/io.mjs'
import { conversation } from '../src/core/conversation.mjs'
import { workBridge } from '../src/tools/work/bridge.mjs'
import { phoneInput } from '../src/channels/app/input.mjs'
import { callJobs } from '../src/tasks/jobs.mjs'
import { relay } from '../src/channels/voice/call.mjs'
import { upstream } from '../src/channels/voice/upstream.mjs'
import { taskRequest } from '../src/mind/task-intent.mjs'

const tmp=()=>fs.mkdtempSync(path.join(STATE_DIR,'continuous-'))
const flush=()=>new Promise(resolve=>setImmediate(resolve))
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))
test('private Feishu, phone and acknowledged voice use one ordered focus after restart',async()=>{
  const dir=tmp()
  let now=Date.parse('2026-12-15T10:00:00+08:00'), system
  const options={dir,clock:()=>now,answer:(_,o)=>{system=o.system;return '好呀'}}
  const m=conversation(options)
  await m.chat('a','明天去西湖')
  now+=40*60000
  await phoneInput('我们几点出发？',m)
  assert.match(system,/明天去西湖/)
  assert.match(m.voiceTurn('刚才'),/几点出发/)
  m.saveVoice('v','上午十点','约好了',++now)
  m.saveVoice('late','较早的问题','迟到的回答',now-1000)
  const next=conversation(options)
  await next.chat('b','那就这么定了')
  assert.ok(system.indexOf('较早的问题')<system.indexOf('上午十点'))
  assert.match(system,/约好了/)
  now+=24*3600000
  assert.doesNotMatch(next.voiceTurn('你好'),/上午十点/)
  assert.match(next.voiceTurn('继续上次的话题'),/上午十点/)
})

function setup(){
  const tasks=[], replies=[], dir=tmp()
  let bridge
  const d=new ChatDaemon({
    io:stdoutIO(()=>{}),cfg:{...config.chat,cwd:dir},stateFile:path.join(dir,'state.json'),
    contextFn:()=>'',mcpConfig:false,catchUp:false,
    personal:{name:'personal',bindWork(daemon){return bridge=workBridge(daemon,(_,text)=>replies.push(text))}},
    runFn(opts){
      const item={opts,changes:[]}
      tasks.push(item)
      return {promise:new Promise(resolve=>{item.finish=resolve}),
        steer(text,redirect){item.changes.push({text,redirect});return true},
        stop(reason){item.finish({stopReason:reason,elapsedMs:1})}}
    },
  })
  const start=async (id,text)=>{
    await d.handleEvent({message_id:id,chat_id:'oc_1',chat_type:'p2p',message_type:'text',content:text || '机密项目 '+id,
      create_time:String(Date.now()),sender_type:'user',sender_id:d.cfg.ownerOpenId})
    await flush()
  }
  return {d,tasks,replies,bridge,start}
}

test('direct work is manageable from personal and voice, target is pinned and details never leave work',async()=>{
  const {d,tasks,replies,bridge,start}=setup()
  await start('om_a')
  await start('om_b')
  assert.equal(bridge.snapshot().length,2)
  assert.match(bridge.control(taskRequest('停止任务'),'x').literal,/多个任务/)
  const jobs=callJobs({taskSnapshot:bridge.snapshot,taskControl:bridge.control,subscribeVoice:bridge.subscribeVoice},s=>replies.push(s))
  jobs.route(true)
  assert.match(jobs.manage(taskRequest('调整任务一，只看日志'),'v').literal,/已提交/)
  assert.deepEqual(tasks[0].changes,[{text:'只看日志',redirect:true}])
  const stale=bridge.control({kind:'stop',id:1},'s')
  await bridge.handle({id:'f',text:'补充工作 #1：只读'})
  assert.equal(stale.approve(),false)
  assert.equal(tasks[0].changes.length,2)
  assert.equal(tasks[1].changes.length,0)
  const item=bridge.control({kind:'stop',id:2},'stop')
  assert.equal(item.approve(),true)
  tasks[0].finish({sessionId:'one',sawInit:true,result:{text:'机密结果'},elapsedMs:500})
  await d.idle()
  assert.equal(bridge.snapshot().find(x=>x.id===1).state,'replied')
  assert.equal(bridge.snapshot().find(x=>x.id===2).state,'stopped')
  assert.doesNotMatch(JSON.stringify([bridge.snapshot(),bridge.context(),replies]),/机密|只看日志|只读/)
  assert.equal(stale.approve(),false)
  jobs.close()
  const resume=bridge.control(taskRequest('继续工作 #1'),'c')
  assert.equal(resume.approve(),true)
  assert.equal(resume.approve(),false)
  await flush()
  assert.equal(tasks[2].opts.sessionId,'one')
  tasks[2].finish({sessionId:'one',sawInit:true,result:{text:'done'},elapsedMs:500})
  await d.idle()
})

test('queued edits are persisted and cancellation only removes the exact task',async()=>{
  const {d,tasks,bridge,start}=setup()
  d.paused=true
  await start('om_a')
  await start('om_b')
  assert.equal(bridge.control(taskRequest('调整任务 #2：先查看'),'q').approve(),true)
  assert.equal(bridge.control(taskRequest('停止任务一'),'s').approve(),true)
  assert.equal(d.queue.length,1)
  d.paused=false
  d.pump()
  await flush()
  assert.match(tasks[0].opts.prompt,/先查看/)
  tasks[0].finish({sessionId:'two',sawInit:true,result:{text:'done'},elapsedMs:500})
  await d.idle()
  for (const text of ['停止工作吗？','我想取消任务一吗','停止任务？','如果要停止任务','今天工作有点累']) assert.equal(taskRequest(text),undefined)
})

test('model connection recovers inside the call, dropping stale audio and restoring fresh context',async()=>{
  const socket=()=>Object.assign(new EventEmitter(),{readyState:1,out:[],send(s){this.out.push(JSON.parse(s))},terminate(){this.readyState=3}})
  const a=socket(),b=socket(),down=[]
  const phone=Object.assign(new EventEmitter(),{send:s=>down.push(s),close:assert.fail})
  const cloud=upstream(a,async()=>b,[1])
  const emit=(s,type,data={})=>s.emit('message',JSON.stringify({type,...data}))
  relay(phone,cloud,{voiceContext:()=> '新的背景',voiceTurn:()=> '手机刚聊到西湖'},assert.fail,()=> 'reply')
  emit(a,'session.updated')
  a.emit('close')
  phone.emit('message',Buffer.alloc(10),true)
  await sleep(15)
  emit(b,'session.created')
  assert.equal(b.out.length,1)
  assert.equal(b.out[0].session.instructions,'新的背景')
  emit(b,'session.updated')
  emit(a,'response.audio.delta',{response_id:'old',delta:'aaaa'})
  emit(b,'input_audio_buffer.speech_started',{item_id:'b'})
  emit(b,'conversation.item.input_audio_transcription.completed',{item_id:'b',transcript:'继续'})
  await flush()
  assert.match(b.out.at(-1).response.instructions,/刚聊到西湖/)
  assert.equal(down.filter(x=>x==='ready').length,2)
  assert.ok(!down.some(Buffer.isBuffer))
  phone.emit('close')
  assert.equal(b.readyState,3)
})

test('live headset adjustment never enters private history, applies once without a challenge',async()=>{
  const {bridge,tasks,start,d}=setup()
  await start('om_live')
  const down=[],spoken=[]
  const phone=Object.assign(new EventEmitter(),{send:s=>down.push(s),close:assert.fail})
  const cloud=Object.assign(new EventEmitter(),{send(){},terminate(){}})
  const emit=(type,data={})=>cloud.emit('message',JSON.stringify({type,...data}))
  const say=async(item_id,transcript)=>{
    emit('input_audio_buffer.speech_started',{item_id})
    emit('conversation.item.input_audio_transcription.completed',{item_id,transcript})
    await flush()
  }
  relay(phone,cloud,{taskSnapshot:bridge.snapshot,taskControl:bridge.control,voiceContext:()=>'',saveVoice:assert.fail,
    recordVoice(_,text){assert.doesNotMatch(text,/只读/)}},async text=>{spoken.push(text);return Buffer.alloc(6)},async()=>({choice:'reply'}))
  emit('session.updated')
  phone.emit('message','route:headset',false)
  await say('a','把任务一改成只读。')
  assert.equal(down.at(-1),'end:1')
  assert.match(spoken[0],/已提交/)
  phone.emit('message','played:1',false)
  assert.deepEqual(tasks[0].changes,[{text:'改成只读',redirect:true}])
  await say('c','确认执行三四五')
  assert.equal(tasks[0].changes.length,1)
  phone.emit('close')
  tasks[0].finish({sessionId:'ok',sawInit:true,result:{text:'done'},elapsedMs:1})
  await d.idle()
})

test('startup indexes recent answered work threads exactly once, without replaying or copying their content',async()=>{
  const {d,bridge,tasks,replies}=setup()
  d.threads.om_old={key:'om_old',status:'open',sessionId:'legacy',lastActiveAt:d.now(),routeTurns:[{kind:'final',text:'机密结果'}]}
  d.threads.om_incomplete={...d.threads.om_old,key:'om_incomplete',routeTurns:[{kind:'user',text:'机密请求'}]}
  bridge.onStart()
  bridge.onStart()
  assert.equal(bridge.snapshot().length,1)
  assert.doesNotMatch(bridge.context(),/机密/)
  assert.equal(tasks.length+replies.length,0)
  const item=bridge.control(taskRequest('继续工作一'),'resume')
  assert.equal(item.approve(),true)
  await flush()
  assert.equal(tasks[0].opts.sessionId,'legacy')
  tasks[0].finish({sessionId:'legacy',sawInit:true,result:{text:'done'},elapsedMs:2})
  await d.idle()
})

test('an unnumbered direction change and stop follow the same running task',async()=>{
  const {bridge,tasks,start,d}=setup()
  await start('om_x','排查流量')
  await bridge.handle({id:'a',text:'换个方向查'})
  assert.deepEqual(tasks[0].changes,[{text:'换个方向查',redirect:true}])
  await bridge.handle({id:'b',text:'刚才那个先停一下'})
  await flush()
  assert.equal(bridge.snapshot()[0].state,'stopped')
  assert.equal(d.queue.length,0)
})

test('ambiguous reference is clarified by a keyword, later pronouns follow the chosen job across channels',async()=>{
  const {bridge,tasks,start,d,replies}=setup()
  await start('om_x','查一下昨天的流量')
  await start('om_y','核对公司账单')
  await bridge.handle({id:'a',text:'换个方向查'})
  assert.match(replies.at(-1),/哪一件/)
  assert.doesNotMatch(replies.at(-1),/账单|流量/)
  assert.equal(tasks.flatMap(x=>x.changes).length,0)
  await bridge.handle({id:'b',text:'查流量的那个'})
  assert.deepEqual(tasks[0].changes,[{text:'换个方向查',redirect:true}])
  const request=bridge.resolve('刚才那个先停一下',null,'voice')
  assert.equal(request.id,1)
  const item=bridge.control(request,'c')
  assert.equal(item.approve(),true)
  await flush()
  assert.equal(bridge.snapshot().find(x=>x.id===1).state,'stopped')
  assert.ok(d.running.has('om_y'))
  assert.equal(bridge.resolve('刚才那个先停一下',null,'voice').id,undefined)
  tasks[1].finish({elapsedMs:10,result:{text:'好了'}})
  await d.idle()
})

test('a choice references the exact original options even if one finishes, never the new list position',async()=>{
  const {bridge,tasks,start,d}=setup()
  await start('om_a')
  await start('om_b')
  const ask=()=>bridge.resolve('刚才那个先停一下','stop','call')
  assert.match(ask().literal,/哪一件/)
  assert.equal(bridge.resolve('Ubuntu 怎么样了',null,'call'),undefined)
  assert.match(ask().literal,/哪一件/)
  tasks[1].finish({elapsedMs:1,result:{text:'done'}})
  await flush()
  assert.match(bridge.resolve('第一个',null,'call').literal,/变了/)
  assert.ok(d.running.has('om_a'))
  assert.equal(bridge.resolve('刚才那个先别停','resume','call'),undefined)
  assert.equal(bridge.resolve('停止那个服务','stop','call'),undefined)
  assert.equal(bridge.resolve('先别说话','stop','call'),undefined)
  assert.equal(bridge.resolve('如果我说换个方向查呢','redirect','call'),undefined)
  tasks[0].finish({elapsedMs:1,result:{text:'done'}})
  await d.idle()
})

test('work thread overrides global focus and no new execution is queued',async()=>{
  const {bridge,tasks,start,d}=setup()
  await start('om_a','查机房')
  await start('om_b','查服务')
  bridge.control({kind:'progress',id:2},'p')
  await d.handleEvent({message_id:'om_m',message_type:'text',chat_type:'p2p',chat_id:'oc_1',
    root_id:'om_a',thread_id:'omt_om_a',content:'换个方向查',sender_id:d.cfg.ownerOpenId,sender_type:'user',create_time:String(Date.now())})
  assert.deepEqual(tasks[0].changes,[{text:'换个方向查',redirect:true}])
  assert.equal(tasks[1].changes.length,0)
  assert.equal(bridge.resolve('刚才那个先停一下',null,'call').id,1)
  assert.equal(d.queue.length,0)
  for(const x of tasks)x.finish({elapsedMs:1,result:{text:'done'}})
  await d.idle()
})

test('earphones can select by keyword, then act on just that task',async()=>{
  const {bridge,tasks,start,d}=setup()
  await start('om_a','分析网站流量')
  await start('om_b','检查线上日志')
  const spoken=[], down=[]
  const phone=Object.assign(new EventEmitter(),{send:v=>down.push(v),close:assert.fail})
  const cloud=Object.assign(new EventEmitter(),{send(){},terminate(){}})
  const emit=(type,data={})=>cloud.emit('message',JSON.stringify({type,...data}))
  const say=async(item_id,transcript)=>{
    emit('input_audio_buffer.speech_started',{item_id})
    emit('conversation.item.input_audio_transcription.completed',{item_id,transcript})
    await flush()
    phone.emit('message','played:'+item_id,false)
  }
  relay(phone,cloud,{taskControl:bridge.control,taskResolve:bridge.resolve,taskRevision:bridge.revision,
    taskSnapshot:bridge.snapshot,saveVoice:assert.fail,voiceContext:()=>''},
    async text=>{spoken.push(text);return Buffer.alloc(8)},()=>({choice:'reply'}))
  emit('session.updated')
  phone.emit('message','route:headset',false)
  await say('1','刚才那个先停一下。')
  assert.match(spoken[0],/哪一件/)
  await say('2','日志那个。')
  assert.match(spoken[1],/已提交/)
  assert.doesNotMatch(spoken.join(''),/网站流量|线上日志/)
  assert.equal(d.running.size,1)
  assert.ok(d.running.has('om_a'))
  phone.emit('close')
  tasks[0].finish({elapsedMs:1,result:{text:'done'}})
  await d.idle()
})

test('a recently stopped task resumes in its original session after a change of direction',async()=>{
  const {bridge,tasks,start,d}=setup()
  await start('om_a','调查流量')
  tasks[0].opts.onUpdate({sessionId:'s-a'},{type:'system',subtype:'init'})
  await bridge.handle({id:'q',text:'刚才那个先停一下'})
  await d.idle()
  await bridge.handle({id:'r',text:'换个方向查'})
  await flush()
  assert.equal(tasks[1].opts.sessionId,'s-a')
  assert.equal(tasks[1].opts.prompt,'换个方向查')
  tasks[1].finish({elapsedMs:1,result:{text:'done'}})
  await d.idle()
})

test('按工具真实返回汇报，转向清空旧进度，私聊没有命令和输出',async()=>{
  const {d,tasks,bridge,start}=setup()
  await start('om_progress')
  const update=e=>tasks[0].opts.onUpdate({phase:'tool'},e)
  update({type:'assistant',message:{content:[{type:'tool_use',id:'a',name:'Bash',input:{command:'npm test secret-project'}}]}})
  assert.match(bridge.voiceProgress(),/正在等测试返回/)
  update({type:'user',message:{content:[{type:'tool_result',tool_use_id:'a',is_error:true,content:'sensitive'}]}})
  assert.match(bridge.context(),/异常返回/)
  assert.doesNotMatch(bridge.context(),/secret-project|sensitive/)
  assert.ok(bridge.control({id:1,kind:'redirect',text:'换个角度'},'key').approve())
  assert.doesNotMatch(bridge.context(),/异常返回/)
  update({type:'item.completed',item:{id:'b',type:'command_execution',command:'docker logs secret',exit_code:0}})
  tasks[0].finish({sessionId:'one',sawInit:true,result:{text:'机密结果'},elapsedMs:500})
  await d.idle()
  assert.match(bridge.voiceProgress(),/日志查询/)
  assert.doesNotMatch(bridge.voiceProgress(),/secret|机密/)
})

test('disagreeing speech and transcript cannot turn into a confident name across calls',async()=>{
  const dir=tmp(), opts={dir,clock:()=>1797396790000}
  const first=conversation(opts)
  first.saveVoice('a','我的猫。','你平时喊它什么？',1797396716000)
  first.saveVoice('b','天空蓝。','团子，挺顺口的，是因为它很圆吗？',1797396723000)
  first.saveVoice('c','是的。','这只小猫叫团子。',1797396731000)
  const next=conversation(opts)
  const query='我的猫叫什么名字？'
  assert.doesNotMatch(next.voiceTurn(query),/天空蓝|团子/)
  assert.doesNotMatch(await next.voiceRecall(query),/天空蓝|团子/)
  assert.match(next.voiceClarification(query),/没听准/)
  assert.equal(next.voiceClarification('几点了'),undefined)
  next.saveVoice('d',query,next.voiceClarification(query),1797396746000)
  next.saveVoice('e','团子。','团子，记住了。',1797396756000)
  assert.equal(next.voiceClarification(query),undefined)
  assert.match(conversation(opts).voiceTurn(query),/团子/)
})

test('confirmed corrections match voice ID and time, preserve raw history and annotate bad replies',async()=>{
  const dir=tmp(),at=1797396723970
  const m=conversation({dir})
  m.recordVoice('a','错误',at)
  m.saveVoice('a','错误','听到了',at,at+100)
  m.saveVoice('b','叫什么','错误',at+200,at+300)
  fs.writeFileSync(path.join(dir,'voice-corrections.json'),JSON.stringify({
    a:{role:'user',at,name:'小雪'},b:{role:'reply',at:at+200,name:'小雪'}
  }))
  const next=conversation({dir,clock:()=>at+400})
  const rows=(await next.history('2026-12-16')).messages
  assert.equal(rows[0].text,'小雪。')
  assert.match(rows.at(-1).text,/错误.*更正为小雪/)
  assert.doesNotMatch(next.voiceTurn('刚才'),/错误/)
  assert.match(fs.readFileSync(path.join(dir,'conversation.jsonl'),'utf8'),/错误/)
})

test('Folo requests only use fixed read-only commands, never pass user text as arguments',async()=>{
  const {wantsFolo,readFolo}=await import('../src/tools/reading/folo.mjs')
  assert.equal(wantsFolo('帮我看看FOLO未读'),true)
  assert.equal(wantsFolo('别查 Folo 未读'),false)
  assert.equal(wantsFolo('看一下微信未读'),false)
  const answer=await readFolo('看看 Folo 未读 --verbose',undefined,async args=>{
    assert.deepEqual(args,['timeline','--limit','10','--unread-only'])
    return {entries:[{read:true,entries:{title:'旧闻'}},{entries:{title:'资讯'}}]}
  })
  assert.match(answer,/资讯/)
  assert.doesNotMatch(answer,/旧闻/)
})

test('隔天换入口接续未命名的话题，同时区分任务回执和当前页面',async()=>{
  const dir=tmp()
  let now=Date.parse('2026-12-15T10:00:00+08:00'),system
  const options={dir,clock:()=>now,answer:(_,o)=>{system=o.system;return '好呀'}}
  const first=conversation(options)
  first.saveVoice('a','周六我们去西湖看落日','那就傍晚去吧',now)
  now+=86400000
  const next=conversation(options)
  next.bindPhone(()=>({active:[],recent:[{app:'微信',summary:'已发送'}],
    current:{pages:[{app:'微信',display:'独立屏',page:'分享页'}]},unanswered:[{user:'那天带相机'}]}))
  const q='几点出门合适呀'
  await phoneInput(q,next)
  for(const frame of [system,next.voiceTurn(q,await next.related(q))]){
    for(const phrase of ['西湖看落日','傍晚去吧','已发送','独立屏','分享页','那天带相机'])assert.ok(frame.includes(phrase),phrase)
  }
  now+=8*86400000
  assert.doesNotMatch(next.voiceTurn(q,await next.related(q)),/西湖看落日/)
})

test('长对话压缩早期记录，保留开头和最近一轮',async()=>{
  const now=Date.now(),m=conversation({dir:tmp(),clock:()=>now})
  for(let i=0;i<25;i++)m.saveVoice('v'+i,'关于行程第'+i+'段','回答第'+i+'段',now-25000+1000*i)
  const frame=m.voiceTurn('后来呢',await m.related('后来呢'))
  assert.match(frame,/关于行程第0段/)
  assert.match(frame,/回答第24段/)
  assert.equal(m.snapshot('',true,true).turns.length,10)
  assert.ok(m.snapshot('',true,true).earlier.length<=5)
})

test('超过一周的语义命中无需特定问法，跨入口复用，按指定日期限制',async()=>{
  const dir=tmp()
  let now=Date.parse('2026-12-01T12:00:00+08:00'),system
  const options={dir,clock:()=>now,answer:(_,o)=>{system=o.system;return '好呀'},
    encode:async texts=>texts.map(t=>t.includes('动物')||t.includes('橘猫')?[1,0]:[0,1])}
  const first=conversation(options)
  first.saveVoice('a','我们在湖边捡到橘猫','真可爱',now)
  now+=12*86400000
  const next=conversation(options)
  await next.warm()
  const q='那只小动物后来呢'
  assert.match(next.voiceTurn(q,await next.related(q)),/湖边捡到橘猫/)
  assert.equal((await next.related('昨天见到的小动物呢'))(),'')
  await next.chat('b',q)
  assert.match(system,/湖边捡到橘猫/)
})

test('检索结束到屏幕刷新之间发生更正，旧候选和摘录均失效',async()=>{
  let now=Date.now()
  const m=conversation({dir:tmp(),clock:()=>now,encode:async texts=>texts.map(()=>[1])})
  await m.chat('a','记住，我喜欢蓝色风筝')
  await m.warm()
  const old=await m.related('春游带什么')
  assert.match(old(),/蓝色风筝/)
  const {id,token}=m.lifeView().rows.find(x=>x.token)
  now++
  assert.equal(m.editNote({action:'correct',id,token,text:'我喜欢黄色风筝'}),200)
  assert.doesNotMatch(m.voiceTurn('春游带什么',old),/蓝色风筝/)
  await m.warm()
  assert.match((await m.related('春游带什么'))(),/黄色风筝/)
})
