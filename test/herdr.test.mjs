import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {herdrRegistry} from '../src/tasks/herdr.mjs'

test('coalesce parallel list reads, recover transient timeout, require live control lookup',async()=>{
  let n=0,now=0,offline=false
  const reg=herdrRegistry({now:()=>now,warn(){},load:async()=>{
    n++
    if(offline||n===1)throw Error('timeout')
    return {terminals:[{address:'t1',status:'running'}]}
  }})
  const rows=await Promise.all([reg.list(),reg.list(),reg.fresh()])
  assert.equal(n,2)
  assert.equal(rows[2][0].status,'running')
  now=4000;offline=true
  assert.equal((await reg.list())[0].status,'unknown')
  await assert.rejects(reg.fresh())
  now=100000
  await assert.rejects(reg.list())
  offline=false
  assert.equal((await reg.list())[0].status,'running')
})
test('pane request strips terminal text and rejects address changes',async()=>{
  const reg=herdrRegistry({warn(){},load:async()=>({address:'t1',state:'live',screen:'hidden',argv:'hidden',foreground:{pid:3,argv:'hidden'}})})
  assert.doesNotMatch(JSON.stringify(await reg.get('t1')),/hidden/)
  await assert.rejects(reg.get('t2'))
})
