import '../scripts/test-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {monitor} from '../src/core/capabilities.mjs'
import {adapterIndex} from '../src/tasks/experience.mjs'
import {workspaceService} from '../src/tasks/workspaces.mjs'
import {currentTask} from '../src/tasks/overview.mjs'

test('health probes coalesce, back off only failures and clear them on recovery',async()=>{
  let t=1,calls=0
  const p=monitor({slow:()=>++calls===1?new Promise(()=>{}):true,healthy:()=>true},
    {now:()=>t,onChange:()=>{},timeout:20})
  const pending=p.tick()
  await p.tick()
  assert.equal(calls,1)
  await pending
  assert.deepEqual(p.issues(),['slow'])
  await p.tick()
  assert.equal(calls,1)
  t+=60000
  await p.tick()
  assert.deepEqual(p.issues(),[])
  p.close()
  t+=3600000
  await p.tick()
  assert.equal(calls,2)
})
test('consecutive failures temporarily demote a previously reliable read route',()=>{
  const now=100000000
  const r={tool:'feishu',operation:'messages.list',workSpace:['test']}
  const runs=Array.from({length:12},(_,i)=>{
    const status=i<10?'completed':'failed'
    return {status,steps:[{...r,status,at:now-12+i,adapters:['list']}]}
  })
  assert.ok(adapterIndex(runs,now)(r,'list')<0.5)
  assert.ok(adapterIndex(runs,now+1800001)(r,'list')>0.5)
})
test('derived title follows original goal, never replaces a session name or survives changed input',async()=>{
  let original='帮我查一下现在的进度'
  const idx=workspaceService({dialog:()=>({original}),classify:async()=>[{n:0,workSpace:['personal'],title:'核对任务进度'}]})
  const x={tool:'web',id:'tool:1',workSpace:['personal']}
  await idx.update([x])
  assert.equal(idx.decorate(x).title,'核对任务进度')
  assert.equal(idx.decorate({...x,title:'我的标题'}).title,'我的标题')
  original='另一个目标'
  assert.equal(idx.decorate(x).title,undefined)
})
test('archive removes old pauses but never active work or an approval',()=>{
  for(const [state,current] of [['paused',false],['approval',true],['running',true]]){
    assert.equal(currentTask({state,group:state==='running'?'running':'attention',at:10},8*86400000),current)
  }
})
test('the compact UI exposes four task labels without replacing executor state',async()=>{
  const {card}=await import('../src/tasks/overview.mjs')
  for(const [state,group,label] of [['pending','running','进行中'],['waiting','attention','等你决定'],['completed','done','已完成'],['partial','attention','未完成']]){
    const x=card({id:'tool:1',state,group,tool:'web'})
    assert.equal(x.displayState,label)
    assert.equal(x.state,state)
  }
})
