import '../scripts/test-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {once,EventEmitter} from 'node:events'
import {readFileSync} from 'node:fs'
import {contracts,validateService} from '../src/shared/services.mjs'
import {chatOnly} from '../src/conversation/service.mjs'
import {realtimeCap} from '../src/core/runtime.mjs'
import {serve} from '../src/core/transport.mjs'
import {failedDelivery} from '../src/shared/delivery.mjs'
import {commitMemory} from '../src/infrastructure/storage/state.mjs'
import {githubQuery} from '../src/tools/work/github.mjs'
import {deviceClient} from '../src/devices/client.mjs'

test('one owner per RPC, no implicit task or device cross-registration',()=>{
  const keys=Object.values(contracts).flatMap(x=>x.split(' '))
  assert.equal(new Set(keys).size,keys.length)
  for(const [role,list] of Object.entries(contracts)){
    const methods=Object.fromEntries(['status',...list.split(' ')].map(k=>[k,()=>{}]))
    validateService(role,methods)
    assert.throws(()=>validateService(role,{...methods,unexpected(){}}))
    const entry=readFileSync(new URL('../src/'+role+'/service.mjs',import.meta.url),'utf8')
    for(const other of Object.keys(contracts))if(role!==other)assert.ok(!entry.includes('../'+other+'/service.mjs'))
  }
})
test('unavailable device hub rejects only unsent writes and never retries',async()=>{
  for(const submitted of [false,true,undefined]){
    let count=0
    const client=deviceClient({status:()=>[]},{call:async(role,op)=>{
      assert.equal(role,'devices')
      if(op==='deviceStatus')return []
      count++
      throw Object.assign(Error(),{submitted})
    }})
    try{
      const data=await client.apply({task:{id:'test'}},'add','x','id')
      assert.equal(count,1)
      assert.equal(data.delivery,submitted===false?'rejected':'unknown')
      assert.deepEqual(data,failedDelivery({submitted}))
    }finally{client.close()}
  }
})
test('execution and devices cannot change the memory document',()=>{
  const old=process.env.HER_SERVICE_ROLE
  try{
    for(const role of ['execution','devices']){
      process.env.HER_SERVICE_ROLE=role
      assert.throws(()=>commitMemory(0,{}),/writer mismatch/)
    }
  }finally{if(old===undefined)delete process.env.HER_SERVICE_ROLE;else process.env.HER_SERVICE_ROLE=old}
})
test('phone dialogue survives unavailable adapter and upgrades in place',async()=>{
  let server,next,reply=0
  const host='127.0.0.1'
  const memory={voiceMind:async(_,io)=>io.chatOnly,chat:async()=>{reply++;return 'OK'}}
  const cap=realtimeCap({host,peer:host,port:0},memory,()=>{},async()=>({
    serve:(config,data)=>server=serve(config,data,{WebSocketServer:EventEmitter})
  }),()=>next)
  await cap.onStart()
  try{
    assert.ok(server.degraded)
    if(!server.server.listening)await once(server.server,'listening')
    const url='http://'+host+':'+server.server.address().port
    assert.equal((await fetch(url+'/tasks')).status,503)
    const result=await fetch(url+'/input',{method:'POST',headers:{'content-type':'application/json','x-companion-client':'android'},body:JSON.stringify({text:'你好'})})
    assert.equal((await result.json()).reply,'OK')
    assert.equal(reply,1)
    assert.equal(await chatOnly(memory).memory.voiceMind({},{}),true)
    next={core:{},memory,metrics:{record(){}}}
    cap.onHeartbeat(Date.now())
    assert.equal(server.degraded,false)
    assert.ok(server.server.listening)
  }finally{cap.onShutdown()}
})

test('device RPC does not expose a generic gh command',()=>{
  for(const args of [['auth','status'],['api','graphql','-f','query=mutation{}'],['repo','list','other']])
    assert.throws(()=>githubQuery({},[args,20000],{}),/denied/)
})
