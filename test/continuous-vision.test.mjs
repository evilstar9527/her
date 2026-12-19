import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {cameraChannel} from '../src/tools/vision/camera.mjs'
import {mobileDialogue} from '../src/tools/mobile/dialogue.mjs'
const key='a'.repeat(36)
const tick=()=>new Promise(r=>setImmediate(r))
function setup(t){
  const sent=[],calls=[]
  const channel=cameraChannel({send:x=>sent.push(x)},()=>{},async(...args)=>{calls.push(args);return '杯子在桌上'})
  t.after(()=>channel.reset())
  const prefix=()=>sent.at(-1).slice(0,43)
  function image(){
    const jpg=Buffer.from([255,216,255,1,255,217]).toString('base64')
    channel.receive(prefix()+'+'+jpg)
    channel.receive(prefix()+'end')
  }
  channel.receive('photo:v1')
  return {channel,sent,calls,image,prefix}
}
test('默认不采集，只有手机开启才能连续看。抽帧与回看隔离，停止清空',async t=>{
  const {channel,sent,calls,image}=setup(t)
  await channel.look('save','保存',0,30)
  assert.equal(sent.length,0)
  channel.receive('photo:watch:front:'+key)
  assert.ok(sent.at(-1).endsWith(':frame:0:'+key))
  image()
  await tick()
  assert.equal(channel.observations(0).frames[0].observation,'杯子在桌上')
  assert.equal(channel.observations(1).frames.length,0)
  const replay=channel.look('review','看二十秒前',0,20)
  assert.ok(sent.at(-1).endsWith(':frame:20:'+key))
  image()
  assert.equal((await replay).literal,'杯子在桌上')
  assert.equal(channel.observations(0).frames.length,1)
  assert.equal(calls[1][2],'front')
  channel.receive('photo:off:'+key)
  assert.equal(channel.observations(0),undefined)
})
test('手动保存抢占自动抽帧，只有手机确认导出才报成功，超范围不发出',async t=>{
  const {channel,sent,calls,prefix}=setup(t)
  channel.receive('photo:watch:back:'+key)
  const save=channel.look('save','保存刚才那段',0,30)
  assert.equal(sent[1],'photo-cancel')
  assert.ok(sent[2].endsWith(':save:30:'+key))
  channel.receive(prefix()+'saved')
  assert.match((await save).literal,/已保存/)
  assert.equal(calls.length,0)
  await channel.look('review','十分钟前',0,600)
  assert.equal(sent.length,3)
  const failed=channel.look('save','保存一分钟',0,60)
  channel.receive(prefix()+'missing')
  assert.doesNotMatch((await failed).literal,/已保存/)
  channel.reset()
  assert.equal(channel.observations(0),undefined)
})
test('断开丢弃未完成请求，迟到帧不会上传',async t=>{
  const {channel,calls,image}=setup(t)
  channel.receive('photo:watch:front:'+key)
  image()
  channel.reset()
  await tick()
  assert.equal(calls.length,0)
})
test('语音保存要求本轮引用，不能复用旧授权',async()=>{
  const agent=mobileDialogue(assert.fail,{think:async()=>({tool:'camera',args:{lens:'save',authorization:'保存刚才的录像',seconds:42}})})
  assert.deepEqual(await agent.resolve('保存刚才的录像'),{camera:'save',seconds:42})
  assert.equal((await agent.resolve('讲个故事')).camera,undefined)
})
