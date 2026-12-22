import '../scripts/test-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {taskBoard,currentTask,taskName} from '../src/tasks/overview.mjs'

test('activity and history keep user tasks and exclude internal receipts',()=>{
  const now=Date.now()
  const records=['memory','observe','session','life','work','mobile','plan','web'].map(tool=>({tool,id:tool,state:'completed',verified:1,summary:'done',at:now}))
  const board=taskBoard(records)
  assert.equal(board.total,4)
  assert.equal(board.counts.done,4)
  assert.ok(board.items.every(x=>!currentTask(x,now)))
  assert.equal(records.length,8)
  for(const state of ['running','draft','paused','waiting'])assert.ok(currentTask({state,group:state==='running'?'running':'attention',at:0},now))
  assert.ok(!currentTask({group:'unknown',at:now},now))
  assert.ok(!currentTask({group:'running',readOnly:true}))
  assert.equal(taskBoard([{tool:'mobile',trial:true,id:'check'}]).total,0)
  assert.ok(!currentTask({group:'unknown',at:now-86400000*3},now))
  assert.ok(!currentTask({group:'attention',state:'expired',at:now},now))
})

test('card names prefer descriptive labels and never fall back to reference numbers',()=>{
  const item={id:'claude:aaaabbbbcccc',agent:'Claude',repository:'demo',readOnly:true}
  assert.equal(taskName({...item,title:'修复会话同步'}),'修复会话同步')
  assert.equal(taskName({...item,title:'demo · Claude · bcccc'}),'demo · Claude 会话')
  assert.equal(taskName({...item,title:item.id,goal:'核对语音转写'}),'核对语音转写')
  assert.equal(taskName({tool:'feishu',operation:'unread.list'}),'查看飞书未读')
})
