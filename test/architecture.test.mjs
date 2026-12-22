import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter,once} from 'node:events'
import {existsSync,mkdtempSync,readFileSync,readdirSync,realpathSync} from 'node:fs'
import {join,dirname,resolve,relative} from 'node:path'
import {fileURLToPath} from 'node:url'
import {STATE_DIR} from '../src/infrastructure/config.mjs'
import {conversation} from '../src/core/conversation.mjs'
import {executionRuntime} from '../src/core/execution.mjs'
import {mobileCheckpoint} from '../src/tasks/recovery.mjs'
import {taskHub} from '../src/tasks/hub.mjs'
import {serve} from '../src/core/transport.mjs'
import {phoneInput} from '../src/channels/app/input.mjs'
import {taskText} from '../src/mind/text.mjs'

const temp=()=>mkdtempSync(join(STATE_DIR,'architecture-'))
const noExternal=async()=>({items:[]})
const active=items=>items.filter(x=>x.group==='running').map(x=>x.id).sort()

test('App 首页、任务中心、飞书、手机文字和语音使用同一执行轮次和验收状态',async()=>{
  const dir=temp(),inputs=[]
  const memory=conversation({dir,root:dir})
  const jobs=[
    {id:'work:1',runId:1,at:1,state:'running',active:true},
    {id:'work:1',runId:2,at:2,state:'replied',progress:{acceptance:'reviewing'}},
    {id:'work:3',runId:3,at:3,state:'queued'}
  ]
  const phone={id:'mobile:m',runId:'m',at:3,app:'音乐',state:'paused'}
  const core={taskHistory:()=>[phone],snapshot:()=>({active:[{runId:'m',app:'音乐',running:phone.state==='running',status:'设备状态'}],recent:[]}),recent(){}}
  Object.assign(memory,{taskObserve:()=>jobs,voiceMind:async x=>{inputs.push(x);return {answer:'看到了'}}})
  const app=taskHub({core,memory,external:noExternal})
  memory.taskState=app.stateReader
  memory.bindTaskState(app.stateReader)
  memory.bindPhone(core.snapshot)
  memory.bindExecution(taskText(app,memory,core))
  const voice=taskHub({core,memory,external:noExternal})
  assert.equal(voice.stateReader,app.stateReader)
  const pending=Promise.withResolvers()
  const running=memory.agent.session('read').run({tool:'folo',operation:'timeline.list'}, {},()=>pending.promise)
  async function check(n){
    const before=inputs.length,home=memory.lifeView().home
    const board=(await app.overview()).tasks
    assert.equal(home.active,n)
    assert.equal(home.active,board.counts.running)
    assert.deepEqual(active(voice.current()),active(board.items))
    await memory.chat('test-'+inputs.length,'帮我看看现在的情况')
    await phoneInput('告诉我最新情况',memory)
    assert.equal(inputs.length,before+2)
    for(const input of inputs.slice(-2))assert.deepEqual(active(input.context.currentTasks),active(board.items))
  }
  await check(3)
  jobs[1].progress.acceptance='partial'
  await check(2)
  phone.state='running'
  await check(3)
  jobs[0].state='failed'
  pending.resolve({status:'completed',data:{items:[]}})
  await running
  await check(2)
  assert.equal(voice.current().find(x=>x.id==='work:1').runId,2)
})

test('关闭及重启通话服务不关闭执行器，不重复订阅或重放操作',async t=>{
  const dir=temp(),memory=conversation({dir,root:dir})
  let listeners=0
  const runtime=executionRuntime({...memory,subscribeVoice(){listeners++;return ()=>listeners--}},dir)
  t.after(()=>runtime.close())
  const job=Promise.withResolvers()
  runtime.core.watch(job.promise)
  for(let i=0;i<2;i++){
    const server=serve({host:'127.0.0.1',peer:'127.0.0.1',port:0},{execution:runtime},{WebSocketServer:EventEmitter})
    await once(server.server,'listening')
    server.close()
    assert.ok(runtime.inflight())
    assert.ok(memory.hasExecution())
    assert.equal(listeners,1)
  }
  job.resolve()
  await runtime.inflight()
  assert.equal(runtime.inflight(),null)
  runtime.close()
  assert.equal(memory.hasExecution(),false)
  assert.equal(listeners,0)
})

test('旧记录补齐任务号，过期或未知检查点不能恢复命令',()=>{
  const old={history:[{runId:0,state:'receipt'}],pending:[{id:0}]}
  const migrated=mobileCheckpoint(old,null)
  assert.equal(migrated.history[0].id,'mobile:0')
  assert.equal(migrated.pending,undefined)
  assert.deepEqual(mobileCheckpoint(migrated,null),migrated)
  assert.deepEqual(mobileCheckpoint({...old,version:2},null),{})
  assert.deepEqual(mobileCheckpoint({...old,version:1,epoch:1},2),{})
})

test('领域模块不能反向引入交互入口或依赖旧目录，旧入口不得重新出现',async()=>{
  const src=fileURLToPath(new URL('../src',import.meta.url))
  for(const folder of ['core','conversation','execution','devices','shared','mind','memory','life','tasks','tools','infrastructure']){
    for(const f of readdirSync(join(src,folder),{recursive:true}).filter(x=>x.endsWith('.mjs'))){
      const path=join(src,folder,f)
      for(const [,spec] of readFileSync(path,'utf8').matchAll(/(?:from\s*|import\s*\(?\s*)['"](\.[^'"]+\.mjs)['"]/g)){
        const target=relative(src,realpathSync(resolve(dirname(path),spec)))
        assert.doesNotMatch(target,/^(private\/|\.\.\/voice\/)/,path)
        if(!['core/runtime.mjs','core/daemon.mjs','core/transport.mjs'].includes(relative(src,path)))assert.ok(!target.startsWith('channels/'),path+' -> '+target)
      }
    }
  }
  for(const old of ['private','../voice','../mobile-opration','deepseek.mjs','tasks/review.mjs','tasks/text.mjs'])
    assert.equal(existsSync(join(src,old)),false,old)
  assert.deepEqual(readdirSync(src).filter(name=>!name.startsWith('.')).sort(),
    ['channels','cli.mjs','conversation','core','devices','execution','infrastructure','life','memory','mind','shared','tasks','tools'])
})

test('外部回执按扫描顺序隔离，迟到的旧状态和会话标题不进入对话',async()=>{
  const dir=temp(),memory=conversation({dir,root:dir})
  const core={snapshot:()=>({active:[],recent:[]})}
  const late=Promise.withResolvers()
  let n=0
  const external=()=>++n===1?late.promise:{items:[{id:'herdr:A',readOnly:true,status:'working',title:'私人标题'}]}
  const hub=taskHub({core,memory,external})
  memory.bindTaskState(hub.stateReader)
  const first=hub.overview()
  await Promise.resolve()
  const latest=await hub.overview()
  late.resolve({items:[]})
  await first
  assert.equal(latest.list.counts.running,1)
  assert.equal(memory.lifeView().home.active,1)
  assert.deepEqual(active(hub.current()),['herdr:A'])
  assert.doesNotMatch(JSON.stringify(hub.current()),/私人标题/)
})

test('源码、脚本和测试中的相对模块路径均可解析',()=>{
  const root=fileURLToPath(new URL('../',import.meta.url))
  const files=['bin/her']
  for(const dir of ['src','scripts','test','apps/android']){
    for(const name of readdirSync(join(root,dir),{recursive:true})){
      if(name.endsWith('.mjs') && !name.includes('node_modules/'))files.push(join(dir,name))
    }
  }
  for(const file of files){
    const path=join(root,file)
    const specs=readFileSync(path,'utf8').matchAll(/(?:^\s*(?:import|export)\b[^'"\n]*?\bfrom\s*|^\s*import\s*|\bimport\s*\(\s*|new URL\(\s*)['"](\.\.?\/[^'"\s]+\.mjs)['"]/gm)
    for(const [,spec] of specs)assert.ok(existsSync(resolve(dirname(path),spec)),file+' -> '+spec)
  }
})

test('飞书、语音、App 与 MCP 各自接入，共享能力不经其他入口调用',()=>{
  const channels=fileURLToPath(new URL('../src/channels/',import.meta.url))
  for(const file of readdirSync(channels,{recursive:true})){
    if(!file.endsWith('.mjs') || file.includes('node_modules/'))continue
    const path=join(channels,file)
    for(const [,spec] of readFileSync(path,'utf8').matchAll(/(?:from\s*|import\s*\(?\s*)['"](\.[^'"]+\.mjs)['"]/g)){
      const dest=relative(channels,resolve(dirname(path),spec))
      if(!dest.startsWith('../'))assert.equal(dest.split('/')[0],file.split('/')[0],file+' -> '+dest)
    }
  }
})

test('模型请求保持各自的服务地址、参数和超时，不跨服务重试',async()=>{
  const {deepseekChat}=await import('../src/infrastructure/models/deepseek.mjs')
  const {decisionAnswers}=await import('../src/infrastructure/models/bailian.mjs')
  const requests=[]
  const fetchFn=async(url,options)=>{
    requests.push({url,...options,body:JSON.parse(options.body)})
    return {ok:true,json:async()=>({output:{answers:{intent:{choice:'add'}}}})}
  }
  const cfg={base:'https://example.invalid/',path:'/systemone',model:'decision'}
  const state={message:'test'},questions={intent:{type:'choice'}}
  const result=await decisionAnswers(state,questions,{key:'test',cfg,fetchFn,timeoutMs:900})
  assert.equal(result.intent.choice,'add')
  assert.equal(requests[0].url,'https://example.invalid/systemone')
  assert.deepEqual(requests[0].body,{model:cfg.model,state,questions})
  const signal=new AbortController().signal
  await deepseekChat(fetchFn,'test',signal,{model:'deepseek-test',messages:[]})
  assert.equal(requests[1].url,'https://api.deepseek.com/chat/completions')
  assert.equal(requests[1].signal,signal)
  assert.ok(requests.every(r=>r.signal && r.redirect==='error'))
  let attempts=0
  assert.equal(await decisionAnswers(state,questions,{key:'test',cfg,fetchFn:async()=>{attempts++;return {ok:false}}}),null)
  assert.equal(attempts,1)
})

test('共享页面决策与经验模块不依赖具体应用名称或包名',()=>{
  const base=new URL('../src/tools/mobile/',import.meta.url)
  for(const file of ['agent.mjs','screen.mjs','navigation.mjs','routines.mjs','routes.mjs','runtime.mjs',
      'skills.mjs','experience.mjs','updates.mjs','directory.mjs','android/LocalNavigation.java',
      'android/NavigationTrail.java','android/RouteMemory.java']){
    const code=readFileSync(new URL(file,base),'utf8')
    assert.doesNotMatch(code,/美团|哔哩哔哩|B站|小红书|微信|com\.sankuai|tv\.danmaku|com\.xingin|com\.tencent\.mm/i,file)
  }
})
