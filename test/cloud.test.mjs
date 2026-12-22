import '../scripts/test-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash,randomBytes} from 'node:crypto'
import {EventEmitter} from 'node:events'
import {credential} from '../src/core/cloud-edge.mjs'
import {coordinator} from '../src/core/nodes/coordinator.mjs'
test('device credentials require pre-enrollment',()=>{
  const token=randomBytes(32).toString('hex')
  const check=credential(createHash('sha256').update(token).digest('hex'))
  assert.ok(check(token))
  for(const v of [undefined,token+'0',null,'',randomBytes(32).toString('hex')])assert.equal(check(v),false)
  assert.throws(()=>credential(''))
})
test('device inference respects the provider JSON contract and cannot introduce another host',async()=>{
  const {chooseDevice}=await import('../src/tasks/work-route.mjs')
  const candidates=[{device:'first'},{device:'second'}]
  for(const device of ['first','unregistered']){
    const answer=await chooseDevice({goal:'inspect',engine:'claude',area:'alpha',candidates},{
      key:async()=>'test',request:async(_,init)=>{
        const body=JSON.parse(init.body)
        assert.match(body.messages[0].content,/json/i)
        return Response.json({choices:[{message:{content:JSON.stringify({device})}}]})
      }
    })
    assert.equal(answer,device==='first'?device:undefined)
  }
})

test('gateway-only hosts bind to workspace, support cancellation and alternate paths without nodes',async t=>{
  const {gatewaySSH}=await import('../src/core/nodes/gateway-ssh.mjs')
  const {mkdtempSync,writeFileSync}=await import('node:fs')
  const dir=mkdtempSync((await import('node:os')).tmpdir()+'/her-ssh-')
  const calls=[]
  writeFileSync(dir+'/direct.json',JSON.stringify({build:{target:'primary',alternates:['backup'],area:'alpha',cwd:'/work',sessions:true}}))
  const a=gatewaySSH(dir,async m=>{calls.push(m.target);if(m.target==='primary')throw Error('down')})
  const c=coordinator()
  c.configure(a)
  const task={device:'build',area:'alpha',engine:'claude',prompt:'test',maxMs:1000}
  a.start=()=>assert.fail('cancelled')
  const j=c.run(task)
  j.stop()
  await j.promise
  await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(calls,['primary','backup'])
  assert.equal(c.status()[0].alternate,true)
  const other=c.run({...task,area:'other'})
  other.stop()
  assert.equal(calls.length,2)
  a.start=(m,req,send)=>send({type:'done',code:m.target==='backup'?0:1})
  assert.equal((await c.run(task).promise).exitCode,0)
})

import {launch} from '../src/core/nodes/launch.mjs'
import {PassThrough} from 'node:stream'
import {gatewaySSH} from '../src/core/nodes/gateway-ssh.mjs'
import {mkdtempSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
test('SSH cannot export unregistered workspaces or resume on a different device',async()=>{
  const dir=mkdtempSync(tmpdir()+'/her-ssh-')
  const seen=[]
  writeFileSync(dir+'/direct.json',JSON.stringify({mac:{target:'station',roots:{a:'/a',b:'/b'},engines:['codex','claude']}}))
  const g=gatewaySSH(dir,async m=>seen.push(m.target)),c=coordinator()
  c.configure(g)
  assert.equal(c.status()[0].routes.length,4)
  await assert.rejects(c.call('mac',{operation:'discover'}),/denied/)
  for(const opts of [{area:'other'},{device:'other'},{resume:'not-a-session'},{engine:'bash'}]){
    assert.ok((await c.run({area:'a',engine:'codex',prompt:'hello',...opts}).promise).spawnError)
  }
  assert.deepEqual(seen,[])
})

test('gateway respects capacity and cancels queued jobs, uncertain delivery never reruns',async()=>{
  const c=coordinator(),calls=[]
  const task={prompt:'test',area:'a',engine:'codex',maxMs:3000}
  c.configure({routes:[{device:'mac',area:'a',engine:'codex'}],preferred:()=> 'mac',prepare:async()=>({}),
    start(m,r,send){calls.push(send)}})
  const jobs=Array.from({length:5},()=>c.run(task))
  jobs[4].stop()
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(calls.length,3)
  calls[0]({type:'done',code:1})
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(calls.length,4)
  for(const send of calls.slice(1))send({type:'done',code:0})
  assert.match((await jobs[0].promise).spawnError,/未重发/)
  assert.equal((await jobs[4].promise).stopReason,'stop')
})
test('SSH reconnect uses the last sequence, no replay of the payload',async()=>{
  const frames=[],seen=[]
  const complete=Promise.withResolvers()
  launch({cwd:'/work'},{id:'test',engine:'codex',system:'',prompt:'run once'},msg=>{
    seen.push(msg)
    if(msg.type==='done')complete.resolve()
  },(_,req)=>{
    const p=Object.assign(new EventEmitter(),{stdout:new PassThrough(),kill(){}})
    frames.push(req)
    setImmediate(()=>{
      p.stdout.end(JSON.stringify(req.op==='start'?{seq:1,line:'ok'}:{seq:2,code:0})+'\n')
      p.emit('close')
    })
    return p
  })
  await complete.promise
  assert.deepEqual(seen.map(x=>x.type),['event','disconnected','reconnected','done'])
  assert.deepEqual(frames[1],{op:'attach',id:'test',offset:1})
  assert.equal(seen.at(-1).code,0)
})
test('a remote runtime failure does not mark the host offline and concurrent probes share a check',async()=>{
  const dir=mkdtempSync(tmpdir()+'/her-ssh-')
  writeFileSync(dir+'/direct.json',JSON.stringify({mac:{target:'station',area:'test',cwd:'/work',sessions:true}}))
  let calls=0
  const g=gatewaySSH(dir,async()=>{if(++calls===1)throw Object.assign(Error(),{code:127})})
  const attempts=await Promise.allSettled([g.prepare('mac'),g.prepare('mac')])
  assert.ok(attempts.every(x=>x.status==='rejected'))
  assert.equal(calls,1)
  assert.equal(g.health.get('mac').reachable,true)
  assert.equal(g.health.get('mac').issue,'runtime')
  await g.prepare('mac')
  assert.equal(g.health.get('mac').issue,undefined)
})

test('a stop acknowledgement is not proof of remote termination',async()=>{
  for(const stopped of [true,false]){
    let send,requested=false
    const c=coordinator(),route={area:'a',device:'mac',engine:'claude'}
    c.configure({routes:[route],preferred:()=>route.device,prepare:async()=>({}),
      start(_,req,callback){send=callback;return {stop(){requested=true}}}})
    const task=c.run({...route,prompt:'x'})
    await new Promise(resolve=>setImmediate(resolve))
    task.stop('stopped')
    assert.ok(requested)
    assert.equal(await Promise.race([task.promise,new Promise(r=>setImmediate(r,'waiting'))]),'waiting')
    send({type:'done',code:1,stopped})
    const res=await task.promise
    if(stopped)assert.equal(res.stopReason,'stopped')
    else {assert.equal(res.uncertain,true);assert.ok(!res.stopReason)}
  }
})

test('offline probes do not block healthy engines on the same host',async()=>{
  const c=coordinator(),route={area:'a',device:'mac'}
  c.configure({routes:['claude','codex'].map(engine=>({...route,engine})),preferred:()=>route.device,
    prepare:async(_,engine)=>engine==='codex'?{}:Promise.reject(Error()),
    start(_,req,send){send({type:'done',code:0})}})
  const jobs=Array.from({length:3},()=>c.run({...route,engine:'claude',maxMs:1000}))
  const good=c.run({...route,engine:'codex',maxMs:300})
  assert.equal((await good.promise).exitCode,0)
  for(const j of jobs)j.stop()
})

test('recovery sends only the original execution ID and reads the replay',async()=>{
  const requests=[]
  const id=crypto.randomUUID()
  const done=Promise.withResolvers()
  launch({cwd:'/tmp'},{id,engine:'codex',attach:true},done.resolve,(_,req)=>{
    requests.push(req)
    const p=Object.assign(new EventEmitter(),{stdout:new PassThrough(),kill(){}})
    setImmediate(()=>p.stdout.end('{"seq":1,"code":0}\n'))
    return p
  })
  assert.equal((await done.promise).code,0)
  assert.deepEqual(requests,[{op:'attach',id,offset:0}])
})

test('listener recovers from port conflicts and stays closed after shutdown',async()=>{
  const {listenWithRetry}=await import('../src/core/transport.mjs')
  const s=new EventEmitter(),metrics=[]
  let calls=0
  s.listen=()=>{if(++calls===1)s.emit('error',{code:'EADDRINUSE'});else{s.listening=true;s.emit('listening')}}
  s.close=()=>{s.listening=false;s.emit('close')}
  const stop=listenWithRetry(s,0,'localhost',x=>metrics.push(x),5)
  await new Promise(r=>setTimeout(r,25))
  assert.ok(s.listening)
  stop()
  await new Promise(r=>setTimeout(r,20))
  assert.equal(calls,2)
  assert.deepEqual(metrics,['listenerFailed','listenerRecovered'])
})

test('real worker survives subscriber loss, confirms process exit and replays the terminal frame', {timeout:8000},async t=>{
  const {spawn}=await import('node:child_process')
  const {createConnection}=await import('node:net')
  const {once}=await import('node:events')
  const {createInterface}=await import('node:readline')
  const {workerSource}=await import('../src/core/nodes/launch.mjs')
  const dir=mkdtempSync('/tmp/her-worker-'),socket=dir+'/run'
  writeFileSync(dir+'/claude',`#!/bin/sh
trap '' TERM
echo '{"type":"system","subtype":"init","session_id":"abc"}'
exec sleep 12
`,{mode:0o700})
  const child=spawn(process.execPath,['--input-type=module','-e',workerSource],{
    env:{HOME:dir,PATH:dir+':/usr/bin:/bin'},stdio:['pipe','ignore','inherit']})
  t.after(()=>child.kill())
  child.stdin.end(JSON.stringify({cwd:dir,socket,dir,timeout:6000,args:[],engine:'claude',prompt:'hello'}))
  const {existsSync}=await import('node:fs')
  for(let i=0;i<100&&!existsSync(socket);i++)await new Promise(r=>setTimeout(r,20))
  const read=async req=>{
    const s=createConnection(socket)
    const rl=createInterface({input:s})
    try{
      s.write(JSON.stringify(req)+'\n')
      return JSON.parse((await Promise.race([once(rl,'line'),once(s,'error').then(([e])=>{throw e})]))[0])
    }finally{rl.close();s.destroy()}
  }
  assert.equal((await read({op:'attach',offset:0})).seq,1)
  assert.ok((await read({op:'stop'})).ok)
  const result=await read({op:'attach',offset:1})
  assert.deepEqual(result,{seq:2,code:1,stopped:true})
  assert.deepEqual(await read({op:'attach',offset:1}),result)
})

test('SSH link can return after 75 seconds without a second start',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000})
  const frames=[],seen=[]
  launch({cwd:'/work'},{id:'test',engine:'codex',timeout:180000,prompt:'only once'},msg=>seen.push(msg),(_,req)=>{
    const p=Object.assign(new EventEmitter(),{stdout:new PassThrough(),kill(){}})
    frames.push(req)
    setImmediate(()=>{
      if(Date.now()>90000)p.stdout.end('{"seq":1,"code":0}\n')
      else p.stdout.end()
      p.emit('close')
    })
    return p
  })
  for(let i=0;i<13;i++){
    await new Promise(r=>setImmediate(r))
    t.mock.timers.tick(10000)
  }
  assert.equal(frames[0].op,'start')
  assert.ok(frames.slice(1).every(r=>r.op==='attach'&&!r.prompt))
  assert.equal(seen.at(-1).code,0)
})
