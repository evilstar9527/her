import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {mobileOpration,screens,readRequest,launchApp,pageRequest,choiceIndex} from '../src/tools/mobile/index.mjs'
import {readMac,normalize,destination} from '../src/tools/mobile/mac.mjs'
import {companionCore} from '../src/core/mobile.mjs'
import {relay} from '../src/channels/voice/call.mjs'

function setup(t,reader){
  const commands=[],screen=screens(),core=companionCore({},screen)
  const worker=Object.assign(new EventEmitter(),{readyState:1,send(s){commands.push(s)},terminate(){}})
  core.bind(worker)
  t.after(()=>core.close())
  return {core,screen,commands,worker,op:mobileOpration(core,screen,{reader})}
}
const req=readRequest('帮我在B站搜钢琴视频')
const answer=normalize(req,{source:'api',items:[{id:'BV1xx411c7mD',title:'钢琴曲'},{title:'钢琴练习',id:'BV1xx411c7mE'}]})

test('public search does not consume instructions, quotes, payments or compound goals',()=>{
  assert.equal(req.topic,'钢琴')
  assert.equal(readRequest('帮我看看美团附近有什么好吃的').topic,'')
  assert.equal(readRequest('在小红书上搜一下咖啡').topic,'咖啡')
  for(const q of ['不要看B站推荐','把美团切到主屏','帮我看看小红书私信','帮我看看美团加购去结算','先看看B站再去美团','提醒我看B站热门','“帮我看看小红书”'])assert.equal(readRequest(q),undefined)
  assert.equal(pageRequest('把微信切换到主屏幕'),'微信')
  assert.equal(launchApp('帮我打开B站'),'哔哩哔哩')
  assert.equal(launchApp('别打开美团'),undefined)
  assert.equal(choiceIndex('把第二条切到主屏'),1)
  assert.equal(choiceIndex('第二条'),undefined)
  assert.equal(choiceIndex('不要打开第一条'),undefined)
})

test('local open skips planner, application target is explicit',async()=>{
  const screen=screens(()=>assert.fail())
  const plan=await screen.plan('后台打开小红书')
  const cmd=screen.start(plan)
  assert.equal(cmd.openOnly,true)
  assert.equal(cmd.showResult,undefined)
  screen.cancel()
})
test('public API precedes browser, invalid or blocked data is discarded',async()=>{
  let calls=0
  const browser=async()=>{calls++;return {source:'state',items:[{title:'公开标题'}]}}
  assert.equal((await readMac(req,{api:async()=>answer,browser})).source,'api')
  assert.equal(calls,0)
  assert.equal((await readMac(req,{api:async()=>{throw Error()},browser})).source,'state')
  assert.equal(calls,1)
  assert.equal(normalize(req,{blocked:true,items:answer.items}),undefined)
  assert.equal(normalize(req,{items:[{title:'https://invalid/'}]}),undefined)
  assert.equal(normalize(req,{items:[{title:'标题',id:'javascript:foo'}]}).items[0].id,undefined)
  assert.equal(new URL(destination({...req,topic:'&x=1'})).searchParams.get('x'),null)
})

test('Mac results survive detachment and open only the selected item on request',async t=>{
  const {core,commands,op,worker}=setup(t,async()=>answer)
  worker.readyState=3
  const detach=core.attach(()=>assert.fail())
  const done=op.lookup(req)
  detach()
  await done
  assert.match(core.context(),/钢琴练习/)
  assert.equal(commands.length,0)
  assert.match(op.handoff(null,core.recent()),/第几条/)
  assert.equal(commands.length,0)
  worker.readyState=1
  op.handoff(null,core.recent(),1)
  const cmd=JSON.parse(commands[0].slice(7))
  assert.equal(cmd.itemId,'BV1xx411c7mE')
  assert.equal(cmd.showResult,true)
  assert.equal(cmd.app,'哔哩哔哩')
})

test('read runs on the independent worker without checkout or transfer',async t=>{
  const {core,commands,op}=setup(t,async()=>null)
  await op.lookup(readRequest('帮我看看美团附近外卖'))
  assert.equal(commands.length,1)
  const cmd=JSON.parse(commands[0].slice(7))
  assert.deepEqual(Object.keys(cmd).sort(),['app','browse','id'])
  assert.equal(cmd.app,'美团')
  assert.equal(cmd.browse,true)
  core.event('screen-result:'+cmd.id+':查到两家店')
  assert.match(core.context(),/两家店/)
})
test('cancellation and replacement prevent stale Mac results from triggering device work',async t=>{
  const data=Promise.withResolvers()
  const {op,commands,core,worker}=setup(t,()=>data.promise)
  worker.readyState=3
  const a=op.lookup(req)
  const b=op.lookup(readRequest('看看小红书推荐'))
  assert.match(op.handoff(),/哪个应用/)
  assert.equal(op.cancel('停一下B站'),'selected')
  worker.readyState=1
  data.resolve(answer)
  await Promise.all([a,b])
  const starts=commands.filter(s=>s.startsWith('screen:{'))
  assert.equal(starts.length,0)
  assert.equal(core.recent().app,'小红书')
  assert.equal(core.plans.size,0)
})

test('voice read starts on phone without invoking the model or taking the main screen',async t=>{
  const {core,screen,commands}=setup(t)
  const socket=()=>Object.assign(new EventEmitter(),{readyState:1,send(){},close(){},terminate(){}})
  const phone=socket(),cloud=socket()
  let calls=0
  relay(phone,cloud,{},async()=>Buffer.from([1,2]),()=>{calls++;return 'reply'},screen,core)
  const emit=(type,data)=>cloud.emit('message',JSON.stringify({type,...data}))
  emit('session.updated',{provider:'doubao'})
  phone.emit('message','screen:v6',false)
  emit('input_audio_buffer.speech_started',{item_id:'a'})
  emit('conversation.item.input_audio_transcription.completed',{item_id:'a',transcript:'看看美团附近外卖'})
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(calls,0)
  assert.equal(commands.length,1)
  assert.equal(JSON.parse(commands[0].slice(7)).app,'美团')
  phone.emit('close',1000)
})

test('phone first, one Mac fallback only after unavailable receipt, never after cancellation',async t=>{
  let reads=0
  const {op,commands,core}=setup(t,async()=>{reads++;return answer})
  for(const message of ['已停止手机操作。','请解锁后再试。']){
    await op.lookup(req)
    assert.equal(reads,0)
    const cmd=JSON.parse(commands.at(-1).slice(7))
    core.event('screen-result:'+cmd.id+':'+message)
    core.event('screen-result:'+cmd.id+':'+message)
    await core.inflight()
  }
  assert.equal(reads,1)
  assert.match(core.context(),/钢琴曲/)
})

test('model selects entry, unambiguous field input and submission stay local',async()=>{
  let calls=0
  const screen=screens(()=>{calls++;return {op:'tap',id:0}})
  const {id}=screen.start({...req,query:req.topic,readOnly:true})
  for(const [step,[label,op]] of [['搜索入口','tap'],['搜索框','type'],['已填搜索框','search']].entries()){
    const r=await screen.next({id,step,nodes:[{label,ops:[op]}]})
    assert.equal(r.op,op)
    if(op==='type')assert.equal(r.text,'钢琴')
  }
  assert.equal(calls,1)
  screen.cancel()
})

test('incomplete search results wait, shifted evidence is re-read without replaying a tap',async()=>{
  let calls=0
  const screen=screens(async()=>{calls++;return {op:'done',id:0,summary:'找到钢琴视频'}})
  const {id}=screen.start({...req,query:req.topic,readOnly:true})
  const step=(step,label,ops=[],skipped=false)=>screen.next({id,step,nodes:[{label,ops}],skipped})
  assert.equal((await step(0,'搜索框',['type'])).op,'type')
  assert.equal((await step(1,'已填搜索框',['search'])).op,'search')
  assert.equal((await step(2,'钢琴',['tap'])).op,'wait')
  assert.equal(calls,0)
  assert.equal((await step(3,'钢琴视频')).op,'done')
  assert.equal((await step(4,'钢琴视频合集',[],true)).op,'done')
  assert.equal(calls,2)
  screen.cancel()
})

test('a four-control search skeleton with the query itself is not a result',async()=>{
  const screen=screens((_,data)=>{assert.equal(data.history.at(-1).op,'type');return {op:'tap',id:1}})
  const {id}=screen.start({...req,query:req.topic,readOnly:true})
  const n=(label,...ops)=>({label,ops})
  await screen.next({id,step:0,nodes:[n('搜索框','type')]})
  await screen.next({id,step:1,nodes:[n('已填搜索框','search'),n('搜索','tap')]})
  const action=await screen.next({id,step:2,nodes:[n('返回','tap'),n('钢琴','tap'),n('综合','tap'),n('搜索')]})
  assert.equal(action.op,'wait')
  screen.cancel()
})

test('legacy direct search has no implicit launch route, waits for results and cannot click a product card',async()=>{
  const screen=screens(async(_,input)=>{
    assert.deepEqual(input.allowed,[])
    return {op:'tap',id:0}
  })
  const {id,searchTerm}=screen.start({...req,query:req.topic,readOnly:true})
  assert.equal(searchTerm,undefined)
  const step=(i,label)=>screen.next({id,step:i,directSearch:true,nodes:[{label,ops:['tap','gesture']}]})
  assert.equal((await step(0,'钢琴')).op,'wait')
  assert.equal((await step(1,'钢琴商品广告')).op,'stop')
  screen.cancel()
})

test('read-only cards can be navigation candidates or evidence without being opened',async()=>{
  const screen=screens(async(_,input)=>{
    assert.deepEqual(input.allowed,[['tap',0,'套餐商品'],['tap',1,'外卖']])
    return {op:'done',id:0,summary:'看到了套餐'}
  })
  const {id}=screen.start({app:'美团',goal:'看看附近餐厅',readOnly:true})
  const result=await screen.next({id,step:0,nodes:['套餐商品','外卖'].map(label=>({label,ops:['tap']}))})
  assert.equal(result.op,'done')
  screen.cancel()
})

test('model can prefer a channel over the global search entry',async()=>{
  const screen=screens((_,data)=>{assert.deepEqual(data.allowed, [['tap',0,'搜索入口'],['tap',1,'外卖']]);return {op:'tap',id:1}})
  const cmd=screen.start({...readRequest('看看美团附近有哪些外卖'),readOnly:true})
  assert.equal(cmd.browse,true)
  const r=await screen.next({id:cmd.id,step:0,nodes:['搜索入口','外卖'].map(label=>({label,ops:['tap']}))})
  assert.deepEqual(r,{op:'tap',id:1})
  screen.cancel()
})

test('nearby dining uses unique navigation, sorts once and reads repeat orders',async()=>{
  const screen=screens(async(_,input)=>{
    assert.equal(input.preference,'近到远')
    if(input.history.length<3)return {op:'tap',id:input.history.length===2?1:0}
    return {op:'done',id:1,summary:'发现复购餐品'}
  },Date.now,undefined,()=>({kind:'near',hint:'近到远'}))
  const {id}=screen.start({app:'美团',goal:'看附近外卖',readOnly:true})
  const next=(step,...labels)=>screen.next({id,step,nodes:labels.map(label=>({label,ops:['tap']}))})
  assert.equal((await next(0,'外卖')).op,'tap')
  assert.equal((await next(1,'综合排序')).op,'tap')
  assert.equal((await next(2,'销量最高','距离最近')).id,1)
  assert.equal((await next(3,'距离最近','经常购买的餐品')).op,'done')
  screen.cancel()
})

test('music navigation selects folders without modifying favorites',async()=>{
  const screen=screens((_,input)=>{assert.deepEqual(input.allowed.map(x=>x[1]),[1]);return {op:'tap',id:1}},Date.now,undefined,()=>({kind:'music'}))
  const {id}=screen.start({app:'B站',goal:'听音乐'})
  for(const [step,label] of ['收藏夹','音乐收藏夹'].entries()){
    const action=await screen.next({id,step,nodes:['收藏',label].map(label=>({label,ops:['tap']}))})
    assert.deepEqual(action,{op:'tap',id:1})
  }
  screen.cancel()
})

test('home news reads evidence without opening search or story cards',async()=>{
  const screen=screens(async(_,input)=>{
    assert.equal(input.preference,'首页新闻')
    assert.deepEqual(input.allowed,[['tap',0,'搜索入口'],['tap',1,'今日新闻']])
    return {op:'done',id:1,summary:'今日新闻'}
  },Date.now,undefined,()=>({kind:'feed',hint:'首页新闻'}))
  const {id}=screen.start({app:'小红书',goal:'小红书看看新闻',readOnly:true})
  const result=await screen.next({id,step:0,nodes:['搜索入口','今日新闻'].map(label=>({label,ops:['tap']}))})
  assert.equal(result.op,'done')
  screen.cancel()
})

const checkCreator='看看摩的司机徐师傅有没有更新视频 有最新视频的话给我跳转到最新视频 并且在主屏幕打开'
const creator='摩的司机徐师傅'
const control=(label,...ops)=>({label,ops})
test('meal search extracts dish only, starts with delivery and compares visible offers',async()=>{
  const r=readRequest('我想吃 汉堡了，搜一搜附近好吃便宜 的汉堡 给我推荐一下')
  assert.equal(r.topic,'汉堡')
  assert.equal(r.app,'美团')
  const screen=screens(async(_,input)=>{
    assert.equal(input.goal,r.goal)
    if(input.history.length<2)return {op:'tap',id:input.history.length===0?1:0}
    return {op:'done',id:0,summary:'牛肉汉堡 18元'}
  })
  const {id,browse}=screen.start({...r,query:r.topic,readOnly:true})
  assert.ok(browse)
  const next=(step,...nodes)=>screen.next({id,step,nodes})
  assert.deepEqual(await next(0,control('搜索入口','tap'),control('外卖','tap')),{op:'tap',id:1})
  assert.equal((await next(1,control('搜索入口','tap'))).op,'tap')
  assert.equal((await next(2,control('搜索框','type'))).text,'汉堡')
  assert.equal((await next(3,control('已填搜索框','search'))).op,'search')
  assert.equal((await next(4,control('牛肉汉堡 18元 4.8分 500米','tap'))).op,'done')
  screen.cancel()
})

test('creator update selects only after account evidence and hands off after device receipt',async t=>{
  const req=readRequest(checkCreator)
  assert.equal(req.creator,creator)
  assert.equal(req.show,true)
  const screen=screens(async(_,input)=>{
    if(input.history.length<2)return {op:'tap',id:0}
    assert.ok(input.allowed.some(([op])=>op==='video'))
    return {op:'video',id:2}
  })
  const core=companionCore({},screen), sent=[]
  t.after(()=>core.close())
  core.bind(Object.assign(new EventEmitter(),{readyState:1,send:s=>sent.push(JSON.parse(s.slice(7))),terminate(){}}))
  const op=mobileOpration(core,screen)
  await op.lookup(req)
  const {id,showResult}=sent[0]
  assert.equal(showResult,undefined)
  const next=(step,...nodes)=>screen.next({id,step,nodes})
  assert.equal((await next(0,control('动态','tap'))).op,'tap')
  assert.equal((await next(1,control(creator+' 有新投稿','tap'))).op,'tap')
  assert.deepEqual(await next(2,control(creator),control('最新投稿'),control('骑行日记','tap')),{op:'tap',id:2})
  assert.equal((await next(3,control('骑行日记'),control('简介'),control('另一位作者'))).op,'wait')
  assert.equal((await next(4,control('骑行日记'),control('简介'),control(creator))).op,'done')
  assert.equal(sent.length,1)
  core.event('screen-verified:'+id)
  core.event('screen-result:'+id+':已打开')
  assert.equal(sent.length,2)
  assert.equal(sent[1].handoff,true)
  core.event('screen-moved:'+sent[1].id)
  core.event('screen-result:'+sent[1].id+':已移动')
  assert.match(core.context(),/骑行日记/)
})

test('no creator handoff on unplayed, another creator, stale receipt or missing permission',async()=>{
  for(const [goal,status] of [[checkCreator,'未观看'],[checkCreator,'别人 有新投稿'],['B站看看摩的司机徐师傅有没有更新视频','有新投稿']]){
    const req=readRequest(goal)
    const screen=screens(async()=>({op:'video',id:2}))
    const {id}=screen.start({...req,openUpdate:req.show})
    await screen.next({id,step:0,nodes:[control(creator,'tap')]})
    const r=await screen.next({id,step:1,nodes:[control(creator),control(status),control('骑行日记','tap')]})
    assert.equal(r.op,'stop')
    screen.cancel()
  }
})

test('phone benchmark isolates cold runs without app-specific flags',async()=>{
  let learned=0
  const screen=screens(()=>({op:'tap',id:0}),Date.now,()=>{learned++},()=>({kind:'music'}))
  const plan={app:'B站',goal:'看看B站音乐收藏夹里的曲目',readOnly:true,diagnostic:true}
  const cold=screen.start({...plan,baseline:true})
  assert.equal(learned,0)
  assert.equal(cold.musicFolders,undefined)
  for(const [step,label] of ['收藏夹','音乐收藏夹'].entries()){
    assert.deepEqual(await screen.next({id:cold.id,step,nodes:[{label,ops:['tap']}]}),{op:'tap',id:0})
  }
  assert.equal(screen.start({...plan,app:'小红书'}).musicFolders,undefined)
  assert.equal(learned,1)
  screen.cancel()
})

test('Android POST reaches the active worker via the shared step handler',async()=>{
  const {Readable}=await import('node:stream')
  const {stepHandler}=await import('../src/tools/mobile/screen.mjs')
  const req=Readable.from([Buffer.from(JSON.stringify({id:'active',step:0,nodes:[]}))])
  req.headers={'x-companion-client':'android','content-type':'application/json; charset=utf-8'}
  let code,result
  await stepHandler(async body=>({op:'wait',id:body.id}))(req,{
    writeHead(status){code=status;return this},end(data){result=JSON.parse(data)}
  })
  assert.equal(code,200)
  assert.deepEqual(result,{op:'wait',id:'active'})
})

test('music folder list alone is not evidence of a track',async()=>{
  const screen=screens(async()=>({op:'done',id:0,summary:'找到'}))
  const plan={app:'B站',goal:'看看音乐收藏夹',readOnly:true}
  for(const [labels,firstIsTab,expected] of [[['收藏夹','音乐'],true,'stop'],[['钢琴曲','音乐'],false,'done']]){
    const {id}=screen.start(plan)
    assert.equal((await screen.next({id,step:0,nodes:labels.map((label,i)=>({label,ops:[],navigation:i===1 || firstIsTab}))})).op,expected)
  }
  screen.cancel()
})

test('相同画面换应用或更换目标都遵守本轮决策，旧应用标记无法触发固定路线',async t=>{
  const choices=[2,0,1]
  for(const app of ['新应用','美团','哔哩哔哩','小红书']){
    const calls=[]
    const screen=screens(async(_,input)=>{
      calls.push(input.goal)
      assert.deepEqual(input.allowed.map(x=>x[1]),[0,1,2])
      return {op:'tap',id:choices[calls.length-1]}
    })
    t.after(()=>screen.cancel())
    const goals=['看看最新的投稿','查看个人资料','找找附近商家']
    for(const [i,goal] of goals.entries()){
      const command=screen.start({app,goal,readOnly:true,objective:true,semantic:{permission:{},routine:'music'},
        musicFolders:true,nearby:true,reuseFolder:true,freshMusic:true})
      for(const field of ['musicFolders','nearby','reuseFolder','freshMusic','searchTerm'])assert.ok(!(field in command))
      const nodes=['我的','外卖','新栏目'].map(label=>({label,ops:['tap'],navigation:true}))
      const action=await screen.next({id:command.id,step:0,nodes})
      assert.deepEqual(action,{op:'tap',id:choices[i]})
    }
    assert.deepEqual(calls,goals)
  }
})

test('未接入网页适配器的应用保留完整只读目标和上下文，不回退到公开查询',async t=>{
  const {core,op,commands}=setup(t,()=>assert.fail('unexpected web request'))
  const req={app:'剪辑台',goal:'看看最近的片段',context:'只看最近一天',semantic:{permission:{}}}
  await op.lookup(req)
  const cmd=JSON.parse(commands.at(-1).slice(7))
  assert.equal(cmd.browse,true)
  assert.equal(cmd.adaptive,true)
  assert.equal(core.plans.get(cmd.id).context,req.context)
  core.event('screen-result:'+cmd.id+':请解锁后再试。')
  await core.inflight()
  assert.equal(commands.length,1)
})
