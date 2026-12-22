import test from 'node:test'
import assert from 'node:assert/strict'
import {workControl,followupControl} from '../src/tasks/control.mjs'
import {goalProof,goalMetrics,digest,reviewedStatus} from '../src/tasks/goals.mjs'
import {taskStore} from '../src/tasks/store.mjs'
import {conversationAgent} from '../src/mind/foreground.mjs'
import {taskText} from '../src/mind/text.mjs'
import {liveRecall} from '../src/core/context.mjs'
import {memoryClasses} from '../src/memory/service.mjs'

test('busy control never upgrades append to interrupt',()=>{
  const flags={busy:true,desktop:true}
  assert.equal(workControl('update',['redirect'],flags),undefined)
  assert.equal(workControl('update',['redirect','add'],flags),'add')
  assert.equal(workControl('update',['redirect','add','queue'],flags),'queue')
  assert.equal(workControl('redirect',['redirect'],flags),'redirect')
  assert.equal(workControl('resume',['resume'],flags),undefined)
  assert.equal(workControl('stop',['pause'],flags),'pause')
  for(const choice of ['stop','redirect']){
    assert.equal(followupControl({choice}),'clarify')
    assert.equal(followupControl({choice,probabilities:{[choice]:.96}}),'clarify')
    assert.equal(followupControl({choice,probabilities:{[choice]:.99}}),choice)
  }
})
test('unavailable siblings preserve foreground history, never enter planner or replay',async()=>{
  let result={answer:'hi'},calls=0
  const voiceMind=conversationAgent({requestTurn:async packet=>{
    assert.equal(packet.history[0].content,'prior')
    return result
  }},()=>calls++)
  const state={execution:null,memory:null}
  const hub={capture(){throw Error('offline')},turn(){calls++}}
  const run=taskText(hub,{voiceMind,workers:{services:()=>state},thread:()=>({messages:[{content:'prior'}]})},{})
  assert.equal(await run({user:'hello'}),'hi')
  result={intent:{name:'delegate',args:{}}}
  assert.match(await run({user:'do it'}),/没有执行/)
  state.execution={}
  assert.match(await run({user:'do it'}),/没有执行/)
  assert.equal(calls,0)
})
test('recall deadline, failure, recovery, epoch invalidation',async()=>{
  let mode=0,miss=0,v=0
  const get=liveRecall({clock:Date.now,version:()=>v,ms:10,onMiss:()=>miss++,
    lookup:()=>{if(mode===0)return new Promise(()=>{});if(mode===1)throw Error();return 'fresh'}})
  assert.equal((await get('a'))(),'')
  mode++
  assert.equal((await get('a'))(),'')
  mode++
  const fresh=await get('a')
  assert.equal(fresh(),'fresh')
  v++
  assert.equal(fresh(),'')
  assert.equal(miss,2)
})
test('goal unifies required sets and negative evidence across runs',()=>{
  const a={goalId:'g',stepId:'a',required:['a'],status:'completed'}
  const b={...a,stepId:'b',required:['b','c']}
  const proof=goalProof([a,b])
  assert.equal(proof.status,'partial')
  assert.deepEqual(proof.missing,['c'])
  assert.equal(goalMetrics([a,b]).partial,1)
  assert.equal(goalProof([a,{...b,required:['b'],acceptance:'failed'}]).status,'failed')
  assert.equal(goalProof([a,{...b,required:['b'],acceptance:'unknown'}]).status,'unverified')
})
test('consumed receipt can gain execution proof but never validates the goal',()=>{
  const row={tool:'session',goalId:digest('app:s:k'),status:'unverified',delivery:'consumed'}
  const store=taskStore({rows:()=>[row],now:Date.now,save(){}})
  const phase=(phase,runId='k')=>store.reconcileReceipts({sessions:[{taskId:'s',runId,delivery:'consumed',phase}]})
  assert.equal(phase('running','wrong'),0)
  assert.equal(phase('running'),1)
  assert.equal(phase('completed'),1)
  assert.equal(phase('running'),0)
  assert.equal(row.phase,'completed')
  assert.equal(row.status,'unverified')
})
test('review cannot confirm missing or unexplained substitutes',()=>{
  for(const match of ['missing','alternative',undefined])assert.equal(reviewedStatus({status:'completed',match}),'unverified')
  assert.equal(reviewedStatus({status:'completed',match:'alternative',reason:'差异已说明'}),'completed')
  assert.equal(reviewedStatus({status:'completed',match:'exact'}),'completed')
})
test('memory classes contain only disjoint counts',()=>{
  assert.deepEqual(memoryClasses([{manual:true,care:true},{care:true},{},{outdated:true,manual:true}]),
    {manual:1,care:1,learned:1,outdated:1})
})

test('user goal counts exclude delivery, background and child rows',()=>{
  const rows=['work','life','session','web','mobile'].map((tool,i)=>({goalId:String(i),tool,status:'completed',parentGoal:i===3?'parent':undefined,autonomous:i===4}))
  assert.equal(goalMetrics(rows).total,1)
})
