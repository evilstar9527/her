import '../scripts/test-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import http from 'node:http'
import {spawn} from 'node:child_process'
import {setTimeout as wait} from 'node:timers/promises'
import {createRequire} from 'node:module'
import {randomUUID} from 'node:crypto'
import {join} from 'node:path'
import {mkdirSync,writeFileSync,mkdtempSync} from 'node:fs'

const tmp=mkdtempSync('/tmp/companion-')
const root=join(tmp,'data'),dir=join(root,'voice'),auth=join(tmp,'auth')
const modules=process.env.HER_TEST_MODULES??join(process.env.HOME,'.her/voice/node_modules')
Object.assign(process.env,{HER_HOME:root,HER_ROUTED:'1',HER_SOCKET_ROOT:tmp,HER_EDGE_DIR:auth,HER_REHEARSAL:'1',HER_SERVICES:'1',NODE_PATH:modules})
const ws=createRequire(import.meta.url)(join(modules,'ws'))
const {route}=await import('../src/infrastructure/ingress.mjs')
const {request}=await import('../src/infrastructure/wire.mjs')
const {migrate,saveStateText,stateText}=await import('../src/infrastructure/storage/state.mjs')
const {phoneClient}=await import('../src/conversation/phone.mjs')
const {serve}=await import('../src/core/transport.mjs')
async function until(fn){
  for(let n=0;n<150;n++){
    if(await fn())return
    await wait(40)
  }
  assert.fail('timeout '+String(fn))
}
test('phone socket outlives entry and executor, no action replay or permission renewal',async t=>{
  for(const name of ['conversation','devices','execution'])mkdirSync(join(tmp,'her-'+name),{mode:0o700})
  mkdirSync(auth)
  mkdirSync(dir,{recursive:true})
  writeFileSync(join(auth,'direct.json'),JSON.stringify({test:{area:'personal',target:'offline',engines:['codex'],cwd:tmp}}))
  migrate()
  saveStateText(join(root,'private/memory.json'),JSON.stringify({next:1,notes:[],fence:3}))
  const file=join(dir,'continuity.json')
  saveStateText(file,JSON.stringify({version:1,epoch:3,speech:[{user:'你好',at:Date.now()}],history:[]}))
  migrate()
  const children=new Set()
  async function boot(role){
    const p=spawn(process.execPath,['src/core/services/main.mjs',role],{env:{...process.env,HER_SERVICES:'0'},stdio:['ignore','ignore','inherit']})
    children.add(p)
    await until(async()=>{assert.equal(p.exitCode,null);return (await status(role))?.pid===p.pid})
    return p
  }
  async function stop(p){
    if(p.exitCode===null){const done=once(p,'exit');p.kill();await done}
    children.delete(p)
  }
  const status=role=>request(role,'status',[],{ms:500}).catch(()=>null)
  const server=route({server:http.createServer(),allowed:req=>req.headers['x-companion-client']==='android'&&!req.headers.origin})
  let front,entry,phone
  function leave(){entry?.close();front?.core.close();front=entry=null}
  t.after(async()=>{leave();phone?.terminate();server.close();server.closeAllConnections();await Promise.all([...children].map(stop))})
  async function enter(){
    process.env.HER_SERVICE_ROLE='conversation'
    const memory={memoryEpoch:()=>3}
    front=phoneClient(memory,dir)
    entry=serve({host:'127.0.0.1',peer:'127.0.0.1',port:0},{execution:{...front,memory,metrics:{record(){}}}},ws)
    await once(entry.server,'listening')
    assert.throws(()=>stateText(file),/boundary/)
  }
  await boot('devices')
  let execution=await boot('execution')
  await enter()
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const url='127.0.0.1:'+server.address().port
  const headers={'x-companion-client':'android','content-type':'application/json'}
  assert.equal((await fetch('http://'+url+'/tasks')).status,403)
  phone=new ws.WebSocket('ws://'+url+'/actions',{headers})
  const frames=[]
  phone.on('message',data=>{
    const text=String(data)
    frames.push(text)
    if(text==='health?')phone.send(JSON.stringify({capabilities:{protocol:2,displayState:'ready',display:true,actions:true,power:true,inbox:true}}))
    if(text==='pages?')phone.send(JSON.stringify({pages:[],locked:false}))
  })
  await once(phone,'open')
  await until(()=>front.core.phoneStatus().display)
  assert.equal(front.core.speech[0].user,'你好')
  const connected=(await status('devices')).android.connectedAt
  const id=randomUUID()
  assert.equal(await front.mobile.dispatch({id,selfCheck:true},{app:'测试',selfCheck:true,goal:'检查'}),true)
  await until(()=>frames.some(x=>x.startsWith('screen:')))
  leave()
  const step=await fetch('http://'+url+'/step',{method:'POST',headers,body:JSON.stringify({id:randomUUID()})})
  assert.equal(step.status,200)
  assert.equal((await step.json()).op,'stop')
  phone.send(JSON.stringify({id,message:'检查结束'}))
  await until(()=>frames.includes('receipt:'+id))
  await enter()
  await until(()=>front.core.online)
  assert.equal(front.core.plans.size,0)
  assert.equal((await status('devices')).android.connectedAt,connected)
  const cmd=await front.mobile.start({app:'测试',goal:'查看当前内容',objective:true,readOnly:true,semantic:{permission:{}}})
  assert.ok(cmd?.id)
  await until(()=>frames.some(x=>x.startsWith('screen:')&&x.includes(cmd.id)))
  leave()
  phone.send(JSON.stringify({id:cmd.id,verified:true,message:'已核对当前内容'}))
  await until(()=>frames.includes('receipt:'+cmd.id))
  await enter()
  await until(()=>front.core.online)
  assert.ok(front.core.taskHistory().some(x=>x.runId===cmd.id&&x.endedAt))
  assert.equal(front.core.plans.size,0)
  await stop(execution)
  assert.equal(phone.readyState,1)
  const lost=randomUUID(),token=randomUUID()
  const delayed=JSON.stringify({id:lost,token,at:Date.now()-3*3600000,message:'离线回执'})
  phone.send(delayed)
  phone.send(delayed)
  await until(async()=>(await status('devices')).android.unconfirmed===1)
  execution=await boot('execution')
  await until(()=>front.core.online&&frames.includes('receipt:'+lost+':'+token))
  assert.equal((await status('devices')).android.connectedAt,connected)
  phone.send(delayed)
  await until(()=>frames.filter(x=>x==='receipt:'+lost+':'+token).length===2)
  assert.equal((await status('execution')).phone.unmatched,1)
  assert.equal((await status('devices')).android.unconfirmed,0)
  assert.equal(frames.filter(x=>x.startsWith('screen:')).length,2)
  assert.equal((await status('devices')).android.reconnects,0)
})
